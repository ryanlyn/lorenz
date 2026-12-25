import { isDeepStrictEqual } from "node:util";

import {
  issueHasOpenBlockers,
  issueIsActive,
  routeAgentKind,
  routedToThisWorker,
  settingsWithRouteAgent,
  slotKey,
} from "@lorenz/dispatch";
import { isTerminalState } from "@lorenz/issue";
import {
  Orchestrator,
  type ClaimStoreLike,
  type FinishResult,
  type SlotReservation,
} from "@lorenz/orchestrator";
import { settingsForIssueState, validateDispatchConfig } from "@lorenz/config";
import { AcceptanceExhaustedError, runAgentAttempt, type RunResult } from "@lorenz/agent-runner";
import { workflowFileChanged, workflowStampsEqual } from "@lorenz/workflow";
import {
  acceptanceSummary,
  boundTrackerIssueEventText,
  durationMs,
  errorMessage,
  redactDiagnosticText,
  redactDiagnosticValue,
  systemClock,
  trackerIssueEventsBytes,
  withDerivedMaxInFlight,
  type ClockPort,
  type TimerHandle,
  type UsageTotals,
} from "@lorenz/domain";
import type {
  RuntimeAppStatus,
  RuntimeEventType,
  RuntimeExhaustedEntry,
  RuntimePollStatus,
  RuntimeRetryEntry,
  RuntimeRunHistoryEntry,
  RuntimeRunOutcome,
  RuntimeRunningEntry,
  RuntimeSnapshot,
} from "@lorenz/runtime-events";
import type {
  AcceptanceReport,
  AgentKind,
  AgentUpdate,
  WorkerPoolSettings,
  HookExecutionMessage,
  Issue,
  RunningEntry,
  TrackerChange,
  RuntimeTrackerClient,
  TrackerChangeStream,
  TrackerIssueEvent,
  TrackerIssueEventPage,
  TrackerIssueEventQuery,
  WorkflowDefinition,
} from "@lorenz/domain";
import type { WorkerOutcome, WorkerPool } from "@lorenz/worker-pool";
import {
  checkSlotsPerMachineGate,
  createDispatchCoordinator,
  nullEndpointManager,
  type AcquireRunSlotResult,
  type DispatchCoordinator,
  type RunSlot,
} from "@lorenz/dispatch-coordinator";

import { ProjectionActor } from "./projection.js";
import { RetryScheduler } from "./retry-scheduler.js";
import { reconciliationStopReason } from "./reconciliation.js";

export type RuntimeRunner = (input: Parameters<typeof runAgentAttempt>[0]) => Promise<RunResult>;

const maxPendingIssueEventBytes = 64 * 1024;
const trackerChangeStreamCloseTimeoutMs = 5_000;

export { ProjectionActor } from "./projection.js";
export type { RuntimeProjectionInput } from "./projection.js";
export { RUNTIME_EVENT_TYPES, RUNTIME_RUN_OUTCOMES } from "@lorenz/runtime-events";
export type {
  RuntimeAppStatus,
  RuntimeBlockedEntry,
  RuntimeEvent,
  RuntimeEventType,
  RuntimeExhaustedEntry,
  RuntimePollStatus,
  RuntimeReservingEntry,
  RuntimeRetryEntry,
  RuntimeRunHistoryEntry,
  RuntimeRunLastEvent,
  RuntimeRunningEntry,
  RuntimeRunOutcome,
  RuntimeSnapshot,
} from "@lorenz/runtime-events";
export {
  RUNTIME_RECONCILIATION_REASONS,
  reconciliationStopReason,
  type RuntimeReconciliationReason,
} from "./reconciliation.js";

export interface LorenzRuntimeOptions {
  workflow: WorkflowDefinition;
  client?: RuntimeTrackerClient | undefined;
  clientFactory?: ((settings: WorkflowDefinition["settings"]) => RuntimeTrackerClient) | undefined;
  reloadWorkflow?: (() => Promise<WorkflowDefinition>) | undefined;
  orchestrator?: Orchestrator | undefined;
  /**
   * Optional claim store for the runtime-owned orchestrator. Defaults to an in-memory
   * store; ignored when a pre-built `orchestrator` is supplied.
   */
  claimStore?: ClaimStoreLike | undefined;
  runner?: RuntimeRunner | undefined;
  removeIssueWorkspaces?:
    | ((
        settings: WorkflowDefinition["settings"],
        issueIdentifier?: string | null,
        workerHost?: string | null,
        issue?: Issue,
        options?: { onHookEvent?: ((event: HookExecutionMessage) => void) | undefined },
      ) => Promise<void>)
    | undefined;
  listIssueWorkspaces?:
    | ((settings: WorkflowDefinition["settings"]) => Promise<string[]>)
    | undefined;
  appendLogEvent?: ((logFile: string, event: Record<string, unknown>) => Promise<void>) | undefined;
  onAgentUpdate?: ((issue: Issue, update: AgentUpdate) => void) | undefined;
  onIssueDispatched?: ((issue: Issue) => void) | undefined;
  clock?: ClockPort | undefined;
  /**
   * Settings validation run before each poll, after any workflow reload. The composition
   * root binds this to its registries; the default validates against the process-wide ones.
   */
  validateDispatch?: ((settings: WorkflowDefinition["settings"]) => void) | undefined;
  /**
   * Optional embedded worker pool. When present, the orchestrator is constructed with a capacity
   * probe backed by the pool's `canAcquire` (bypassing the static `sshHosts` selection), and
   * each run acquires a {@link RunSlot} before the runner and releases/fails it in the run's
   * `finally`. Absent (default) preserves the local and `sshHosts` behavior.
   *
   * A bare `workerPool` is wrapped internally in a null-endpoint passthrough
   * {@link DispatchCoordinator} (see {@link LorenzRuntimeOptions.coordinator}), so every run
   * drives the coordinator uniformly while a bare pool injection keeps the default runtime
   * boundary unchanged (`slotsPerMachine=1` + `mcpEndpoint=null`). Prefer threading a
   * pre-built `coordinator`; `workerPool` is the low-churn path that keeps existing injection
   * sites unchanged. When BOTH are supplied, `coordinator` wins.
   */
  workerPool?: WorkerPool | undefined;
  /**
   * Optional embedded dispatch coordinator wrapping a machine {@link WorkerPool} plus an injected
   * per-run MCP endpoint manager. When present it governs capacity and mints a {@link RunSlot}
   * per run exactly as a wrapped {@link LorenzRuntimeOptions.workerPool} would; the daemon builds
   * it once (a reload-surviving singleton) via `buildDispatchCoordinator`. Takes precedence over
   * `workerPool` when both are supplied.
   */
  coordinator?: DispatchCoordinator | undefined;
}

/**
 * Classifies a run error into a worker outcome. Returns `poison` ONLY for typed worker-transport faults
 * (the worker is bad and must be recycled); everything else is `healthy` (a local/config/agent fault
 * that left the worker reusable). Matches typed PREFIXES, not arbitrary substrings, so that
 * `invalid_ssh_timeout` (a local config fault) is never mistaken for the `ssh_timeout` transport
 * fault even though one is a substring of the other.
 */
const POISON_WORKER_ERROR_PREFIXES = [
  "ssh_timeout:",
  "ssh_connection_failed:",
  "remote_home_lookup_failed:",
  "workspace_prepare_failed:",
  // A REMOTE workspace hook (run over SSH against the worker's workerHost) that exits
  // non-zero throws `workspace hook failed with status N: ...`. That is a worker-side
  // fault, so it poisons the worker. The LOCAL hook failure string is
  // `hook failed with status N` (no `workspace ` prefix) and stays healthy.
  "workspace hook failed with status ",
] as const;

const CLAIM_OWNER_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * How often a long-running poll emits a `poll_progress` heartbeat. A poll is normally
 * sub-second, but a tracker scanning a rate-limited backend or a large channel history can block
 * for minutes inside a single fetchCandidateIssues() call while emitting nothing. The heartbeat
 * turns that silent window into periodic log/snapshot updates so the daemon does not look hung.
 * Chosen well above a healthy poll's duration so normal fast polls never emit it.
 */
const POLL_PROGRESS_INTERVAL_MS = 20_000;

export function classifyWorkerOutcome(error: unknown): WorkerOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return POISON_WORKER_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
    ? "poison"
    : "healthy";
}

export interface RuntimeStartOptions {
  once?: boolean | undefined;
  dryRun?: boolean | undefined;
}

export interface PollOptions {
  dryRun?: boolean | undefined;
  waitForRuns?: boolean | undefined;
}

interface PollIntent {
  dryRun: boolean;
  waitForRuns: boolean;
}

type RetrySnapshotEntry = ReturnType<Orchestrator["snapshot"]>["retrying"][number];

function pollIntent(options: PollOptions = {}): PollIntent {
  return {
    dryRun: options.dryRun === true,
    waitForRuns: options.waitForRuns === true,
  };
}

function pollOptionsFromIntent(intent: PollIntent): PollOptions {
  const options: PollOptions = {};
  if (intent.dryRun) options.dryRun = true;
  if (intent.waitForRuns) options.waitForRuns = true;
  return options;
}

function pollOptionsCover(active: PollOptions, requested: PollOptions): boolean {
  const activeIntent = pollIntent(active);
  const requestedIntent = pollIntent(requested);
  return (
    (!activeIntent.dryRun || requestedIntent.dryRun) &&
    (activeIntent.waitForRuns || !requestedIntent.waitForRuns)
  );
}

function mergePollOptions(existing: PollOptions | null, requested: PollOptions): PollOptions {
  if (!existing) return pollOptionsFromIntent(pollIntent(requested));
  const existingIntent = pollIntent(existing);
  const requestedIntent = pollIntent(requested);
  return pollOptionsFromIntent({
    dryRun: existingIntent.dryRun && requestedIntent.dryRun,
    waitForRuns: existingIntent.waitForRuns || requestedIntent.waitForRuns,
  });
}

/**
 * What poll reconciliation learned about already-tracked (running/retrying) issues, split by
 * what the poll should do with each refreshed issue. Both lists contain only issues that are
 * still active, routed to this worker, and unblocked; everything else was released in place.
 */
interface ReconcileOutcome {
  /**
   * Refreshed issues with a retry that is due NOW. Merged into this poll's dispatch candidates
   * so a due retry re-dispatches even when its issue no longer appears in the candidate scan
   * (e.g. its root aged out of a bounded tracker scan window).
   */
  dueRetryCandidates: Issue[];
  /**
   * The remaining refreshed issues, merged into retry-timer sync so a NOT-yet-due retry whose
   * issue is outside the candidate scan still gets its wakeup timer restored (e.g. after a
   * daemon restart). Due entries are excluded on purpose: re-arming an already-due timer every
   * poll would re-poll immediately, and an issue that stays undispatchable would spin the poll
   * loop against the tracker API.
   */
  retryTimerIssues: Issue[];
}

function mergeIssuesById(primary: Issue[], additions: Issue[]): Issue[] {
  if (additions.length === 0) return primary;
  const seen = new Set(primary.map((issue) => issue.id));
  const merged = [...primary];
  for (const issue of additions) {
    if (seen.has(issue.id)) continue;
    seen.add(issue.id);
    merged.push(issue);
  }
  return merged;
}

class ClaimStoreRuntimeError extends Error {
  constructor(
    readonly reason: string,
    readonly original: unknown,
  ) {
    super(errorMessage(original));
  }
}

function throwRuntimeError(error: Error): never {
  throw error;
}

class ActiveRunHandle {
  readonly controller = new AbortController();
  private readonly issueEventListeners = new Set<(events: TrackerIssueEvent[]) => void>();
  private pendingIssueEventBatches: TrackerIssueEvent[][] = [];
  private pendingIssueEventBytes = 0;
  private issueEventDeliveryClosed = false;
  /**
   * Set when the run is force-finished externally (e.g. a stall reconciliation aborts it). The
   * worker pool reads this so a stall-finished run poisons its worker even though the runner surfaces a
   * generic `agent_run_aborted` (which would otherwise classify as healthy).
   */
  reason: "stalled" | null = null;
  abandonClaimOnSettlement = false;

  constructor(
    readonly issueId: string,
    readonly slotIndex: number,
    readonly key: string,
    readonly runId: string,
    readonly workflow: WorkflowDefinition,
    readonly trackerClient: RuntimeTrackerClient,
    private readonly activeRuns: Map<string, ActiveRunHandle>,
    private readonly onRelease: (handle: ActiveRunHandle) => void,
    private readonly onExternalFinish: (handle: ActiveRunHandle) => void,
  ) {
    this.issueEventClient = trackerClient;
  }

  private issueEventClient: RuntimeTrackerClient;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isActive(): boolean {
    return this.activeRuns.get(this.key) === this;
  }

  abort(): void {
    this.controller.abort();
  }

  acceptsIssueEventPush(client: RuntimeTrackerClient): boolean {
    return this.issueEventClient === client;
  }

  issueEventsUseClient(client: RuntimeTrackerClient): boolean {
    return this.issueEventClient === client;
  }

  issueEventSourceClient(): RuntimeTrackerClient {
    return this.issueEventClient;
  }

  rebindIssueEventClient(previous: RuntimeTrackerClient, replacement: RuntimeTrackerClient): void {
    if (this.issueEventClient === previous) this.issueEventClient = replacement;
  }

  async fetchIssueEvents(
    sinceTs: string,
    query: TrackerIssueEventQuery,
  ): Promise<TrackerIssueEventPage> {
    const fetchIssueEvents = this.issueEventClient.fetchIssueEvents?.bind(this.issueEventClient);
    return fetchIssueEvents
      ? fetchIssueEvents(this.issueId, sinceTs, query)
      : { events: [], hasMore: false };
  }

  subscribeIssueEvents(listener: (events: TrackerIssueEvent[]) => void): () => void {
    if (this.issueEventDeliveryClosed) return () => {};
    this.issueEventListeners.add(listener);
    if (this.pendingIssueEventBatches.length > 0) {
      const pending = this.pendingIssueEventBatches;
      this.pendingIssueEventBatches = [];
      this.pendingIssueEventBytes = 0;
      for (const batch of pending) listener(batch);
    }
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.issueEventListeners.delete(listener);
      if (this.issueEventListeners.size === 0) {
        this.issueEventDeliveryClosed = true;
        this.pendingIssueEventBatches = [];
        this.pendingIssueEventBytes = 0;
      }
    };
  }

  publishIssueEvents(events: TrackerIssueEvent[]): void {
    if (!this.isActive || this.issueEventDeliveryClosed || events.length === 0) return;
    if (this.issueEventListeners.size === 0) {
      const boundedEvents: TrackerIssueEvent[] = [];
      for (const event of events) {
        const bounded = boundTrackerIssueEventText(event, maxPendingIssueEventBytes);
        if (!bounded) continue;
        const eventBytes = trackerIssueEventsBytes([bounded]);
        if (this.pendingIssueEventBytes + eventBytes > maxPendingIssueEventBytes) continue;
        boundedEvents.push(bounded);
        this.pendingIssueEventBytes += eventBytes;
      }
      if (boundedEvents.length > 0) this.pendingIssueEventBatches.push(boundedEvents);
      return;
    }
    for (const listener of this.issueEventListeners) listener(events);
  }

  finishExternally(
    reason: "stalled" | null = null,
    options: { abandonClaimOnSettlement?: boolean | undefined } = {},
  ): void {
    const wasActive = this.isActive;
    if (reason) this.reason = reason;
    if (options.abandonClaimOnSettlement) this.abandonClaimOnSettlement = true;
    this.abort();
    if (wasActive) this.onExternalFinish(this);
    this.release();
  }

  release(): void {
    if (!this.isActive) return;
    this.activeRuns.delete(this.key);
    this.onRelease(this);
  }
}

export class LorenzRuntime {
  private client: RuntimeTrackerClient;
  private readonly orchestrator: Orchestrator;
  private readonly runner: RuntimeRunner;
  private readonly clock: ClockPort;
  private readonly appStartedAt: string;
  private readonly validateDispatch: (settings: WorkflowDefinition["settings"]) => void;
  private readonly listeners = new Set<(snapshot: RuntimeSnapshot) => void>();
  private readonly retryScheduler: RetryScheduler;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly settlingRunOwnership = new Set<ActiveRunHandle>();
  private stopped = false;
  private appStatus: RuntimeAppStatus = "starting";
  private pollStatus: RuntimePollStatus = "idle";
  private candidates = 0;
  private eligible = 0;
  private lastPollAt: string | null = null;
  private nextPollAt: string | null = null;
  private lastError: string | null = null;
  private readonly projection = new ProjectionActor();
  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  /** Active state each exhausted issue was first seen in; a later change re-arms it. */
  private readonly exhaustedStates = new Map<string, string>();
  private startupCleanupDone = false;
  private nextRunNumber = 1;
  private pollInProgress: Promise<void> | null = null;
  private activePollOptions: PollOptions | null = null;
  private pendingPollOptions: PollOptions | null = null;
  private workerPoolDrained = false;
  private claimOwnerHeartbeatTimer: TimerHandle | null = null;
  private pendingStoppedClaimSettlements = 0;
  /**
   * Live tracker push subscriptions (see {@link RuntimeTrackerClient.watch}), keyed by the client
   * that owns each stream. Reload hands ownership to the replacement client before opening its
   * stream, preventing backends with exclusive subscriptions from splitting or rejecting the
   * replacement feed. All streams close on `stop()`.
   */
  private readonly changeStreams = new Map<RuntimeTrackerClient, TrackerChangeStream>();
  private readonly openingChangeStreamClients = new WeakSet<RuntimeTrackerClient>();
  private readonly changeStreamGenerations = new WeakMap<RuntimeTrackerClient, number>();
  private changeStreamEnabled = false;
  private issueEventRecoveryWarningIssued = false;
  /**
   * The reload-surviving coordinator singleton. Built here from either the
   * pre-built `input.coordinator` (preferred), or a null-endpoint passthrough
   * wrapping a bare `input.workerPool`, which keeps the default runtime boundary unchanged.
   * `undefined` when neither is supplied, which uses the static/local path.
   */
  private readonly coordinator: DispatchCoordinator | undefined;

  constructor(private readonly input: LorenzRuntimeOptions) {
    this.client =
      input.client ?? input.clientFactory?.(input.workflow.settings) ?? missingRuntimeClient();
    this.clock = input.clock ?? systemClock;
    this.appStartedAt = this.clock.now().toISOString();
    // Prefer the pre-built coordinator; otherwise wrap a bare workerPool in a
    // null-endpoint passthrough so `acquireRunSlot`/`governs`/`canAcquire`/
    // `reconcile`/`drain` drive a uniform surface (default slotsPerMachine=1 +
    // mcpEndpoint=null make this a 1:1 passthrough over the pool). Built once: a
    // reload reconciles it in place, never reconstructs it.
    this.coordinator =
      input.coordinator ?? wrapWorkerPoolInCoordinator(input.workerPool, input.workflow.settings);
    const coordinator = this.coordinator;
    this.orchestrator =
      input.orchestrator ??
      new Orchestrator(
        input.workflow.settings,
        this.clock,
        input.claimStore,
        // The coordinator IS the orchestrator's capacity authority (it satisfies
        // the CapacityProbe shape directly). It is installed for the orchestrator's
        // lifetime whenever it exists, but a reload can disable the underlying pool
        // (draining it to zero) without tearing the authority down. `governs`
        // tracks whether the live pool still governs capacity so a disabled pool
        // falls through to static/local execution instead of permanently blocking
        // dispatch as worker_host_capacity. The coordinator is a reload-surviving
        // singleton (stable identity across reconcile) re-reading live pool state
        // on each call.
        coordinator,
      );
    // Poll nudge: when the pool frees capacity (a worker lands warm after the FIFO
    // waiters had first claim), re-poll promptly so a capacity-skipped issue
    // re-dispatches without waiting out polling.intervalMs.
    coordinator?.onCapacityAvailable(() => this.nudgePollForFreedCapacity());
    this.runner = input.runner ?? runAgentAttempt;
    this.validateDispatch = input.validateDispatch ?? validateDispatchConfig;
    this.retryScheduler = new RetryScheduler(this.clock);
    this.appStatus = "idle";
  }

  get workflow(): WorkflowDefinition {
    return this.input.workflow;
  }

  subscribe(listener: (snapshot: RuntimeSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): RuntimeSnapshot {
    const orchestration = this.orchestrator.snapshot();
    const now = this.clock.now();
    return this.projection.snapshot({
      appStatus: this.appStatus,
      appStartedAt: this.appStartedAt,
      workflowPath: this.workflow.path,
      poll: {
        status: this.pollStatus,
        candidates: this.candidates,
        eligible: this.eligible,
        lastPollAt: this.lastPollAt,
        nextPollAt: this.nextPollAt,
        lastError: this.lastError,
      },
      running: orchestration.running.map((entry) =>
        runtimeRunningEntry(
          entry,
          this.activeRuns.get(slotKey(entry.issue.id, entry.slotIndex))?.runId,
        ),
      ),
      // In-acquire slots, surfaced honestly (host-less) instead of appearing in
      // `running` with a placeholder host.
      reserving: orchestration.reserving.map((entry) => ({ ...entry })),
      retrying: orchestration.retrying.map(runtimeRetryEntry),
      exhausted: orchestration.exhausted.map(runtimeExhaustedEntry),
      blocked: orchestration.blocked.map((entry) => ({ ...entry })),
      usageTotals: liveSnapshotUsageTotals(orchestration.usageTotals, orchestration.running, now),
      rateLimits: orchestration.rateLimits,
      claimStore: orchestration.claimStore,
      logFile: this.workflow.settings.logging.logFile,
    });
  }

  async start(options: RuntimeStartOptions = {}): Promise<void> {
    if (this.stopped) return;
    this.stopped = false;
    this.changeStreamEnabled = !options.once;
    // Open the tracker's push subscription (if any) so a real backend event re-polls
    // immediately instead of waiting out polling.intervalMs. Skipped for --once (which polls
    // exactly once and exits) and for pull-only trackers that do not implement watch().
    if (!options.once) void this.openChangeStream();
    do {
      if (options.once) {
        await this.pollOnce({ dryRun: options.dryRun, waitForRuns: true });
        break;
      }
      // A thrown poll (e.g. tracker fetchCandidateIssues rejecting) must not
      // terminate the recurring daemon loop. pollOnceUnlocked already records a
      // poll_error event and surfaces the error on the snapshot before rethrowing,
      // so swallow the rejection here and continue to the next interval.
      try {
        await this.pollOnce({ dryRun: options.dryRun });
      } catch {
        // Intentionally ignored: the error is already logged as poll_error.
      }
      await delay(this.clock, this.workflow.settings.polling.intervalMs, () => this.stopped);
    } while (!this.stopped);
  }

  stop(): void {
    this.stopped = true;
    this.changeStreamEnabled = false;
    this.appStatus = "stopping";
    this.pendingPollOptions = null;
    // Fire-and-forget: stop() stays synchronous like its sibling abort sites. Stream close is
    // idempotent, and an in-flight open observes this.stopped before retaining its result.
    void this.closeAllChangeStreams();
    // finishExternally (abort + release) mirrors the other abort sites and clears
    // isActive, so the resulting agent_run_aborted rejection is treated as a clean
    // shutdown in runClaim rather than recorded as a failed run. Durable claims are
    // abandoned only after the runner settles; until then a shared store must still
    // show the slot as owned.
    for (const handle of [...this.activeRuns.values()]) {
      this.markStoppedClaimSettlementPending(handle);
      handle.finishExternally(null, { abandonClaimOnSettlement: true });
    }
    this.stopClaimOwnerHeartbeatIfIdle();
    this.retryScheduler.stop();
    this.emit();
  }

  /**
   * Drains the worker pool once (idempotent). `stop()` stays synchronous (it only flips `stopped` and
   * aborts handles), so this is invoked by the daemon's `finally` AFTER `start()` resolves to
   * destroy paid cloud workers before process exit. A no-op when no pool is configured.
   */
  async drainWorkerPool(): Promise<void> {
    if (this.workerPoolDrained) return;
    this.workerPoolDrained = true;
    const deadlineMs = this.workflow.settings.worker.workerPool?.drainDeadlineMs ?? 30_000;
    await this.coordinator?.drain({ deadlineMs });
  }

  async pollOnce(options: PollOptions = {}): Promise<void> {
    if (this.stopped) throw new Error("runtime_stopped");
    if (this.pollInProgress) {
      this.queuePendingPoll(options);
      return this.pollInProgress;
    }
    const poll = this.pollUntilQueueDrained(options);
    this.pollInProgress = poll;
    try {
      await poll;
    } finally {
      if (this.pollInProgress === poll) {
        this.pollInProgress = null;
        this.activePollOptions = null;
        this.pendingPollOptions = null;
      }
    }
  }

  private async pollUntilQueueDrained(options: PollOptions): Promise<void> {
    let nextOptions = options;
    while (true) {
      this.activePollOptions = nextOptions;
      await this.pollOnceUnlocked(nextOptions);
      this.activePollOptions = null;
      const pending = this.pendingPollOptions;
      this.pendingPollOptions = null;
      if (!pending) return;
      nextOptions = pending;
    }
  }

  /**
   * Requests a prompt re-poll after the worker pool freed capacity. The pool fires the
   * hook synchronously inside its settle/reconcile paths (under a per-worker mutex), so
   * the nudge is deferred a microtask to never re-enter them on the same stack. A
   * poll already in progress gets a FORCED follow-up poll queued (merged via the
   * pendingPollOptions machinery) because the freed capacity may post-date that
   * poll's eligibility pass.
   */
  private nudgePollForFreedCapacity(): void {
    queueMicrotask(() => this.requestPromptPoll());
  }

  /**
   * Opens the tracker's push subscription (when {@link RuntimeTrackerClient.watch} is
   * implemented) so a real backend event triggers an immediate poll. Idempotent and
   * fail-soft: a watch() that rejects (or is absent) leaves the runtime on interval polling
   * alone, surfaced as a `tracker_watch_error` event rather than aborting startup. A stop()
   * that races an in-flight open is honored by closing the freshly-opened stream. Callers do not
   * await this method, so a provider that never settles cannot block polling or workflow reload.
   */
  private async openChangeStream(client: RuntimeTrackerClient = this.client): Promise<void> {
    const watch = client.watch?.bind(client);
    if (!watch || this.changeStreams.has(client) || this.openingChangeStreamClients.has(client)) {
      return;
    }
    this.openingChangeStreamClients.add(client);
    const generation = (this.changeStreamGenerations.get(client) ?? 0) + 1;
    this.changeStreamGenerations.set(client, generation);
    try {
      const stream = await watch((change) => {
        if (generation !== this.changeStreamGenerations.get(client)) return;
        this.nudgePollForTrackerChange(client, change);
      });
      // A null stream means the tracker has no push for this config (e.g. credential unset); stay
      // on interval polling silently rather than logging it as a failure.
      if (!stream) return;
      if (
        this.stopped ||
        !this.changeStreamEnabled ||
        generation !== this.changeStreamGenerations.get(client) ||
        (client !== this.client && !this.hasActiveIssueEventClient(client))
      ) {
        await this.closeTrackerChangeStream(stream);
        return;
      }
      this.changeStreams.set(client, stream);
      this.addEvent("tracker_watch_started", this.workflow.settings.tracker.kind ?? "tracker");
    } catch (error) {
      this.addEvent("tracker_watch_error", errorMessage(error));
    } finally {
      if (generation === this.changeStreamGenerations.get(client)) {
        this.openingChangeStreamClients.delete(client);
      }
      if (
        !this.stopped &&
        this.changeStreamEnabled &&
        !this.changeStreams.has(client) &&
        generation !== this.changeStreamGenerations.get(client) &&
        (client === this.client || this.hasActiveIssueEventClient(client))
      ) {
        void this.openChangeStream(client);
      }
    }
  }

  private async closeChangeStream(client: RuntimeTrackerClient): Promise<void> {
    this.changeStreamGenerations.set(client, (this.changeStreamGenerations.get(client) ?? 0) + 1);
    this.openingChangeStreamClients.delete(client);
    const stream = this.changeStreams.get(client);
    this.changeStreams.delete(client);
    if (!stream) return;
    await this.closeTrackerChangeStream(stream);
  }

  private async closeAllChangeStreams(): Promise<void> {
    const clients = new Set<RuntimeTrackerClient>([this.client, ...this.changeStreams.keys()]);
    for (const handle of this.activeRuns.values()) {
      clients.add(handle.trackerClient);
      clients.add(handle.issueEventSourceClient());
    }
    for (const handle of this.settlingRunOwnership) clients.add(handle.trackerClient);
    await Promise.all([...clients].map(async (client) => this.closeChangeStream(client)));
  }

  private hasActiveRunsForTrackerClient(client: RuntimeTrackerClient): boolean {
    for (const handle of this.activeRuns.values()) {
      if (handle.trackerClient === client) return true;
    }
    for (const handle of this.settlingRunOwnership) {
      if (handle.trackerClient === client) return true;
    }
    return false;
  }

  private hasActiveIssueEventClient(client: RuntimeTrackerClient): boolean {
    for (const handle of this.activeRuns.values()) {
      if (handle.issueEventsUseClient(client)) return true;
    }
    return false;
  }

  private hasActiveIssueEventClientOtherThan(client: RuntimeTrackerClient): boolean {
    for (const handle of this.activeRuns.values()) {
      if (!handle.issueEventsUseClient(client)) return true;
    }
    return false;
  }

  private hasDispatchOwnershipConflict(issueId: string): boolean {
    for (const handle of this.activeRuns.values()) {
      if (handle.issueId !== issueId) continue;
      if (handle.trackerClient !== this.client || handle.workflow !== this.workflow) return true;
    }
    for (const handle of this.settlingRunOwnership) {
      if (handle.issueId !== issueId) continue;
      if (handle.trackerClient !== this.client || handle.workflow !== this.workflow) return true;
    }
    return false;
  }

  private retireTrackerClientStream(client: RuntimeTrackerClient): void {
    if (client === this.client || this.hasActiveIssueEventClient(client)) return;
    void this.closeChangeStream(client).then(() => {
      if (
        !this.stopped &&
        this.changeStreamEnabled &&
        !this.hasActiveIssueEventClientOtherThan(this.client)
      ) {
        void this.openChangeStream(this.client);
      }
    });
  }

  private async closeTrackerChangeStream(stream: TrackerChangeStream): Promise<void> {
    let timeout: TimerHandle | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = this.clock.setTimeout(() => {
        reject(
          new Error(
            `tracker change stream close timed out after ${trackerChangeStreamCloseTimeoutMs}ms`,
          ),
        );
      }, trackerChangeStreamCloseTimeoutMs);
      timeout.unref?.();
    });
    try {
      await Promise.race([Promise.resolve().then(async () => stream.close()), timeoutPromise]);
    } catch (error) {
      this.addEvent("tracker_watch_error", errorMessage(error));
    } finally {
      if (timeout) this.clock.clearTimeout(timeout);
    }
  }

  /**
   * Re-poll promptly after the tracker pushed a change. Mirrors {@link nudgePollForFreedCapacity}:
   * a poll already running gets a FORCED follow-up queued so a change that post-dates the active
   * poll's fetch is not lost, and a burst of pushes collapses into a single follow-up. The
   * interval poll remains the safety net, so a dropped push is at worst recovered next interval.
   */
  private nudgePollForTrackerChange(client: RuntimeTrackerClient, change?: TrackerChange): void {
    if (this.stopped) return;
    if (client !== this.client && !this.hasActiveIssueEventClient(client)) return;
    this.addEvent("tracker_push", this.workflow.settings.tracker.kind ?? "tracker");
    const issueEvents = change?.issueEvents;
    if (issueEvents) {
      if (!client.fetchIssueEvents) {
        if (!this.issueEventRecoveryWarningIssued) {
          this.issueEventRecoveryWarningIssued = true;
          this.addEvent(
            "tracker_watch_error",
            "tracker issue event push requires fetchIssueEvents recovery",
          );
        }
      } else {
        const authorizedEvents = issueEvents.events.filter(
          (event) => event.authorizedForSteering === true,
        );
        for (const handle of this.activeRuns.values()) {
          if (handle.issueId === issueEvents.issueId && handle.acceptsIssueEventPush(client)) {
            handle.publishIssueEvents(authorizedEvents);
          }
        }
        if (authorizedEvents.length > 0) {
          // New human input is a reason to try again, so the re-poll waits for the re-arm.
          void this.rearmExhaustedIssue(issueEvents.issueId, "issue_event").then(() =>
            this.requestPromptPoll(),
          );
          return;
        }
      }
    }
    this.requestPromptPoll();
  }

  private requestPromptPoll(): void {
    if (this.stopped) return;
    if (this.pollInProgress) {
      this.queuePendingPoll({}, true);
      return;
    }
    this.pollOnce().catch(() => {
      // Intentionally ignored: pollOnceUnlocked already recorded poll_error.
    });
  }

  private queuePendingPoll(options: PollOptions = {}, force = false): void {
    if (
      !force &&
      ((this.activePollOptions && pollOptionsCover(this.activePollOptions, options)) ||
        (this.pendingPollOptions && pollOptionsCover(this.pendingPollOptions, options)))
    ) {
      return;
    }
    this.pendingPollOptions = mergePollOptions(this.pendingPollOptions, options);
  }

  private async pollOnceUnlocked(options: PollOptions = {}): Promise<void> {
    this.pollStatus = "checking";
    this.appStatus = this.inFlight.size > 0 ? "running" : "polling";
    this.lastPollAt = this.clock.now().toISOString();
    this.lastError = null;

    const dispatched: Array<Promise<void>> = [];
    // A poll that blocks for minutes inside a rate-limited tracker scan would otherwise emit
    // nothing between the start and end emit() below. Heartbeat a `poll_progress` event on a
    // coarse interval so the log file and snapshot show the daemon is still working, not hung.
    // This uses a REAL timer (not the injected clock) on purpose: routing it through the
    // deterministic ClockPort would couple it to scheduling timers such as claim-owner heartbeat
    // and retry scheduling. unref() so it never keeps the process alive.
    const pollStartedMs = Date.now();
    const heartbeat = setInterval(() => {
      const elapsedS = Math.round((Date.now() - pollStartedMs) / 1000);
      try {
        this.addEvent("poll_progress", `still polling (${elapsedS}s elapsed)`);
      } catch {
        // Best-effort observability: a progress heartbeat must never crash a healthy poll.
      }
    }, POLL_PROGRESS_INTERVAL_MS);
    heartbeat.unref?.();
    try {
      this.emit();
      await this.reloadWorkflowIfConfigured();
      this.validateDispatch(this.workflow.settings);
      if (this.workflow.settings.acceptance && !this.client.transitionIssue) {
        throw new Error(
          "acceptance is configured, but this tracker cannot move issues on Lorenz's behalf",
        );
      }
      await this.cleanupTerminalWorkspacesOnce();
      await this.reconcileStalledRuns();
      const reconciled = await this.reconcileTrackedIssues();
      // See ReconcileOutcome for why due retries join the candidates while only not-yet-due
      // reconciled issues join retry-timer sync.
      const issues = mergeIssuesById(
        await this.client.fetchCandidateIssues(),
        reconciled.dueRetryCandidates,
      );
      const eligibleIssues = await this.orchestrator.eligibleIssuesAsync(issues);
      if (!options.dryRun)
        this.syncRetryTimersForIssues(mergeIssuesById(issues, reconciled.retryTimerIssues));
      this.candidates = issues.length;
      this.eligible = eligibleIssues.length;

      if (options.dryRun) {
        this.addEvent("dry_run", `eligible=${eligibleIssues.length} candidates=${issues.length}`);
      } else {
        for (const issue of eligibleIssues) {
          dispatched.push(...(await this.maybeDispatch(issue)));
        }
      }

      if (options.waitForRuns) {
        await Promise.allSettled(dispatched);
      }

      this.pollStatus = "idle";
      this.updateAppStatusFromInFlight();
      this.nextPollAt = new Date(
        this.clock.now().getTime() + this.workflow.settings.polling.intervalMs,
      ).toISOString();
    } catch (error) {
      this.pollStatus = "error";
      this.appStatus = "error";
      this.lastError = redactDiagnosticText(errorMessage(error));
      this.addEvent("poll_error", this.lastError);
      throw error;
    } finally {
      clearInterval(heartbeat);
      this.emit();
    }
  }

  private async maybeDispatch(issue: Issue): Promise<Array<Promise<void>>> {
    if (this.hasDispatchOwnershipConflict(issue.id)) {
      this.addEvent("dispatch_skipped", `${issue.identifier} retained_run_ownership`);
      return [];
    }
    const refreshed = await this.fetchIssueForDispatch(issue);
    if (!refreshed) {
      this.addEvent("dispatch_skipped", `${issue.identifier} missing_before_dispatch`);
      return [];
    }

    const claim = await this.orchestrator.claimAsync(refreshed);
    if (!claim) {
      this.addEvent("dispatch_skipped", `${refreshed.identifier} stale_before_dispatch`);
      return [];
    }
    const routeAgent = routeAgentKind(refreshed, this.workflow.settings);
    if (routeAgent.conflicts) {
      const mappings = routeAgent.conflicts
        .map(({ route, agentKind }) => `${route}=${agentKind}`)
        .join(", ");
      this.addEvent(
        "poll_error",
        `${refreshed.identifier} agent_route_conflict (${mappings}); no route agent override applied`,
      );
    }
    const slotIndex =
      claim.kind === "running" ? claim.entry.slotIndex : claim.reservation.slotIndex;
    const key = slotKey(refreshed.id, slotIndex);
    const runId = `run-${this.nextRunNumber}`;
    this.nextRunNumber += 1;
    // The handle is registered for the WHOLE run lifecycle - including the reserved
    // path's acquire window - so stop()/reconcile abort an in-acquire run (the
    // signal reaches the pool's FIFO waiter) exactly as they abort a running one.
    const handle = new ActiveRunHandle(
      refreshed.id,
      slotIndex,
      key,
      runId,
      this.workflow,
      this.client,
      this.activeRuns,
      (released) => this.retireTrackerClientStream(released.issueEventSourceClient()),
      (settling) => this.settlingRunOwnership.add(settling),
    );
    this.activeRuns.set(key, handle);
    let receiptAcknowledgement: Promise<void> | null;
    let acknowledgement: Promise<void> | null = null;
    try {
      this.syncRetryTimer(refreshed.id);
      await this.startClaimOwnerHeartbeat();
      // On the static/local path the run starts immediately. On the pool-governed
      // path run_reserving marks dispatch intent and run_started moves AFTER
      // bindReservationAsync (inside runReservedClaim): a capacity-refused dispatch
      // never emits a phantom run_started.
      if (claim.kind === "running") {
        this.addEvent("run_started", `${refreshed.identifier} slot=${slotIndex}`);
      } else {
        this.addEvent("run_reserving", `${refreshed.identifier} slot=${slotIndex}`);
      }
      this.input.onIssueDispatched?.(refreshed);
      receiptAcknowledgement = this.acknowledgeIssueReceipt(refreshed);
      if (claim.kind === "running") acknowledgement = this.acknowledgeIssue(refreshed);
    } catch (error) {
      try {
        await this.orchestrator.abandonClaimAsync(refreshed.id, slotIndex);
      } catch {
        // Preserve the heartbeat failure; if the backend is unavailable, abandon may fail too.
      } finally {
        handle.release();
        this.stopClaimOwnerHeartbeatIfIdle();
      }
      throw error;
    }

    const execution =
      claim.kind === "running"
        ? this.runClaim(
            refreshed,
            claim.entry.slotIndex,
            claim.entry.agentKind,
            runId,
            claim.entry.retryAttempt,
            claim.entry.workerHost ?? null,
            handle,
          )
        : this.runReservedClaim(refreshed, claim.reservation, runId, handle);
    let run = acknowledgement
      ? Promise.all([execution, acknowledgement]).then(() => undefined)
      : execution;
    if (receiptAcknowledgement) {
      run = Promise.all([run, receiptAcknowledgement]).then(() => undefined);
    }
    this.inFlight.add(run);
    void run.finally(() => {
      this.settlingRunOwnership.delete(handle);
      this.retireTrackerClientStream(handle.trackerClient);
      this.inFlight.delete(run);
      this.stopClaimOwnerHeartbeatIfIdle();
      this.updateAppStatusFromInFlight();
      this.emit();
    });
    this.emit();
    return [run];
  }

  private acknowledgeIssueReceipt(issue: Issue): Promise<void> | null {
    const acknowledge = this.client.acknowledgeIssueReceipt?.bind(this.client);
    if (!acknowledge) return null;
    return this.observeTrackerAcknowledgement(issue, async () => acknowledge(issue));
  }

  private acknowledgeIssue(issue: Issue): Promise<void> | null {
    const acknowledge = this.client.acknowledgeIssue?.bind(this.client);
    if (!acknowledge) return null;
    return this.observeTrackerAcknowledgement(issue, async () => acknowledge(issue));
  }

  private observeTrackerAcknowledgement(
    issue: Issue,
    acknowledge: () => Promise<boolean>,
  ): Promise<void> | null {
    try {
      return acknowledge().then(
        (acknowledged) => {
          if (acknowledged) this.addEvent("tracker_acknowledged", issue.identifier);
        },
        (error) => {
          this.addEvent("tracker_acknowledge_failed", `${issue.identifier} ${errorMessage(error)}`);
        },
      );
    } catch (error) {
      this.addEvent("tracker_acknowledge_failed", `${issue.identifier} ${errorMessage(error)}`);
      return null;
    }
  }

  private async fetchIssueForDispatch(issue: Issue): Promise<Issue | null> {
    try {
      const refreshed = await this.client.fetchIssuesByIds([issue.id]);
      return refreshed[0] ?? null;
    } catch (error) {
      this.addEvent("dispatch_refresh_failed", `${issue.identifier} ${errorMessage(error)}`);
      return null;
    }
  }

  private async startClaimOwnerHeartbeat(): Promise<void> {
    await this.orchestrator.heartbeatClaimOwnerAsync();
    if (this.claimOwnerHeartbeatTimer) return;
    this.claimOwnerHeartbeatTimer = this.clock.setTimeout(() => {
      void this.heartbeatClaimOwnerWhileActive();
    }, CLAIM_OWNER_HEARTBEAT_INTERVAL_MS);
    this.claimOwnerHeartbeatTimer.unref?.();
  }

  private async heartbeatClaimOwnerWhileActive(): Promise<void> {
    this.claimOwnerHeartbeatTimer = null;
    if (this.activeRuns.size === 0 && this.pendingStoppedClaimSettlements === 0) return;
    try {
      await this.orchestrator.heartbeatClaimOwnerAsync();
    } catch (error) {
      this.handleClaimOwnerHeartbeatFailure(error);
    }
    if (this.activeRuns.size === 0 && this.pendingStoppedClaimSettlements === 0) return;
    this.claimOwnerHeartbeatTimer = this.clock.setTimeout(() => {
      void this.heartbeatClaimOwnerWhileActive();
    }, CLAIM_OWNER_HEARTBEAT_INTERVAL_MS);
    this.claimOwnerHeartbeatTimer.unref?.();
  }

  private handleClaimOwnerHeartbeatFailure(error: unknown): void {
    const message = `claim_owner_heartbeat_failed ${errorMessage(error)}`;
    this.stopped = true;
    this.appStatus = "error";
    this.lastError = redactDiagnosticText(message);
    for (const handle of [...this.activeRuns.values()]) {
      this.markStoppedClaimSettlementPending(handle);
      handle.finishExternally(null, { abandonClaimOnSettlement: true });
    }
    this.retryScheduler.stop();
    this.addEvent("poll_error", message);
  }

  private stopClaimOwnerHeartbeatIfIdle(): void {
    if (this.activeRuns.size > 0) return;
    if (this.pendingStoppedClaimSettlements > 0) return;
    this.stopClaimOwnerHeartbeat();
  }

  private stopClaimOwnerHeartbeat(): void {
    if (!this.claimOwnerHeartbeatTimer) return;
    this.clock.clearTimeout(this.claimOwnerHeartbeatTimer);
    this.claimOwnerHeartbeatTimer = null;
  }

  private updateAppStatusFromInFlight(): void {
    if (this.appStatus === "error") return;
    this.appStatus = this.inFlight.size > 0 ? "running" : "idle";
  }

  /**
   * Phase 1 -> negotiation -> phase 2 for a pool-governed (reserved) claim: drive the
   * coordinator's acquire inside this detached per-run promise (a cold provision never blocks
   * the poll thread), then either bind the reservation to the CONCRETE `slot.workerHost` and run,
   * or cancel the reservation (restoring the consumed retry entry) on a capacity refusal /
   * acquire fault. `run_started` is only emitted after a successful bind.
   */
  private async runReservedClaim(
    issue: Issue,
    reservation: SlotReservation,
    runId: string,
    handle: ActiveRunHandle,
  ): Promise<void> {
    const coordinator = this.coordinator;
    if (!coordinator) {
      // A reservation can only be minted while a capacity probe governs, which in
      // production implies a coordinator. An injected probe without one (test
      // wiring) is treated like an acquire fault: cancel and skip, never strand.
      this.addEvent(
        "dispatch_skipped",
        `${issue.identifier} worker_pool_acquire_error coordinator_missing`,
      );
      await this.cancelReservationAfterSkippedAcquire(issue, reservation, handle, {
        syncRetryTimer: true,
      });
      return;
    }
    let acquired: AcquireRunSlotResult;
    try {
      acquired = await coordinator.acquireRunSlot({
        issueId: issue.id,
        slotIndex: reservation.slotIndex,
        labels: issue.labels,
        // Sticky retry affinity travels on the reservation (the prior run's
        // CONCRETE host from the consumed retry entry).
        affinityKey: reservation.affinityHost,
        timeoutMs: handle.workflow.settings.worker.workerPool?.acquireTimeoutMs ?? 30_000,
        signal: handle.signal,
        // Thread the FULL workflow Settings (with server.port) so the per-run
        // endpoint manager can build the remote endpoint; the WorkerPoolSettings the
        // coordinator holds has no server.port and would fail every acquire.
        settings: handle.workflow.settings,
        // The ACP executor - the only executor - consumes the per-run MCP
        // endpoint over the reverse tunnel, so every run needs one. The flag
        // stays on the request so a future executor that runs its tools
        // in-process can skip minting the endpoint (and its tunnel-ceiling
        // reservation) without an API change.
        needsMcpEndpoint: true,
      });
    } catch (error) {
      // acquireRunSlot() REJECTED outside the no_capacity result path (ledger /
      // filesystem / driver / endpoint-open fault). Handle it like a failed
      // dispatch rather than letting the rejection strand the reservation: cancel
      // it (restoring the consumed retry entry) so the slot is re-evaluated next
      // poll, release the active handle, surface a clear error event (never
      // swallowed), and return WITHOUT running or recording history. The
      // coordinator already settled any just-bound lease healthy before throwing,
      // so there is nothing to settle here.
      this.addEvent(
        "dispatch_skipped",
        `${issue.identifier} worker_pool_acquire_error ${errorMessage(error)}`,
      );
      await this.cancelReservationAfterSkippedAcquire(issue, reservation, handle, {
        syncRetryTimer: true,
      });
      return;
    }
    if (acquired.status !== "bound") {
      // No capacity within the acquire window (EVERY typed no_capacity reason maps
      // to the SAME event - no per-reason differentiation, matching today): cancel
      // the reservation with NO backoff. The consumed retry entry is RESTORED (its
      // deadline already passed) so the issue is immediately re-eligible with its
      // affinity and attempt counter intact; never record history for a run that
      // did not start.
      this.addEvent("dispatch_skipped", `${issue.identifier} worker_host_capacity`);
      await this.cancelReservationAfterSkippedAcquire(issue, reservation, handle, {
        syncRetryTimer: true,
      });
      return;
    }
    const slot = acquired.slot;
    let entry: Awaited<ReturnType<Orchestrator["bindReservationAsync"]>>;
    try {
      entry = await this.orchestrator.bindReservationAsync(reservation, slot.workerHost);
    } catch (error) {
      const bindError = errorMessage(error);
      let releaseErrorMessage: string | null = null;
      try {
        await slot.release("healthy");
      } catch (releaseError) {
        releaseErrorMessage = errorMessage(releaseError);
      }
      handle.release();
      const bindFailureMessage = `claim_bind_failed ${bindError}`;
      this.markRuntimeError(bindFailureMessage);
      let retrySyncError: string | null = null;
      if (handle.abandonClaimOnSettlement) {
        await this.settleStoppedClaim(handle, issue.id, reservation.slotIndex);
      } else {
        try {
          await this.orchestrator.abandonClaimAsync(issue.id, reservation.slotIndex);
          retrySyncError = this.syncRetryTimerSafely(issue.id);
        } catch {
          // Preserve the bind failure event; if the backend is unavailable, abandon may fail too.
        }
      }
      this.stopClaimOwnerHeartbeatIfIdle();
      this.addEvent("dispatch_skipped", `${issue.identifier} bind_reservation_error ${bindError}`);
      if (releaseErrorMessage) {
        this.addEvent(
          "dispatch_skipped",
          `${issue.identifier} bind_reservation_release_error ${releaseErrorMessage}`,
        );
      }
      this.addEvent("poll_error", bindFailureMessage);
      if (retrySyncError) this.addEvent("poll_error", retrySyncError);
      return;
    }
    if (!entry) {
      // The reservation was cancelled/expired during the acquire (cleanup, stop,
      // or the expiry sweep): release the bound worker back to warm inventory (the
      // slot's settled-once guard makes this exactly-once) and skip the run.
      await slot.release("healthy");
      this.addEvent("dispatch_skipped", `${issue.identifier} reservation_lapsed`);
      handle.release();
      await this.settleStoppedClaim(handle, issue.id, reservation.slotIndex);
      return;
    }
    this.addEvent("run_started", `${issue.identifier} slot=${reservation.slotIndex}`);
    const acknowledgement = this.acknowledgeIssue(issue);
    const execution = this.runClaim(
      issue,
      reservation.slotIndex,
      reservation.agentKind,
      runId,
      reservation.retryAttempt,
      slot.workerHost,
      handle,
      slot,
    );
    if (acknowledgement) {
      await Promise.all([execution, acknowledgement]);
    } else {
      await execution;
    }
  }

  private async cancelReservationAfterSkippedAcquire(
    issue: Issue,
    reservation: SlotReservation,
    handle: ActiveRunHandle,
    options: { syncRetryTimer?: boolean | undefined } = {},
  ): Promise<void> {
    let cancelled = false;
    let cancelError: unknown;
    try {
      await this.orchestrator.cancelReservationAsync(reservation);
      cancelled = true;
    } catch (error) {
      cancelError = error;
    } finally {
      handle.release();
      await this.settleStoppedClaim(handle, issue.id, reservation.slotIndex);
      this.stopClaimOwnerHeartbeatIfIdle();
    }
    if (cancelled && options.syncRetryTimer) {
      const retrySyncError = this.syncRetryTimerSafely(issue.id);
      if (retrySyncError) this.addEvent("poll_error", retrySyncError);
    }
    if (!cancelError) return;
    const message = `claim_cancel_failed ${errorMessage(cancelError)}`;
    if (this.appStatus !== "error") {
      this.appStatus = "error";
      this.lastError = redactDiagnosticText(message);
    }
    this.addEvent("poll_error", message);
  }

  private async runClaim(
    issue: Issue,
    slotIndex: number,
    agentKind: AgentKind,
    runId: string,
    attempt: number | null,
    workerHost: string | null,
    handle: ActiveRunHandle,
    slot: RunSlot | null = null,
  ): Promise<void> {
    const trackerClient = handle.trackerClient;
    const workflow = handle.workflow;
    const startedAt = this.clock.now().toISOString();
    const effectiveWorkerHost = workerHost;
    let workerOutcome: WorkerOutcome = "healthy";
    const heartbeatSlot = slot;
    let claimStoreRuntimeError: ClaimStoreRuntimeError | null = null;
    let updateQueue: Promise<void> = Promise.resolve();
    const enqueueUpdate = (update: AgentUpdate): void => {
      const next = updateQueue.then(async () => {
        heartbeatSlot?.heartbeat();
        await this.orchestrator.applyUpdateAsync(issue.id, slotIndex, update);
        this.addEvent(update.type, agentUpdateRuntimeMessage(issue.identifier, update));
        this.input.onAgentUpdate?.(issue, update);
      });
      updateQueue = next.catch((error) => {
        claimStoreRuntimeError ??= new ClaimStoreRuntimeError("claim_update_failed", error);
        handle.abort();
      });
    };
    try {
      const result = await this.runner({
        issue,
        workflow,
        settings: settingsWithRouteAgent(workflow.settings, issue),
        workerHost: effectiveWorkerHost,
        slotIndex,
        // Without this the prompt's `{% if attempt %}` continuation block never renders and every
        // retry restarts the agent as if the workspace were fresh.
        attempt,
        // Thread the bound slot's per-run MCP endpoint (or null on the local /
        // non-pool / null-manager path) into the runner so the ACP executor
        // consumes it and SKIPS its own acquire+release. The coordinator owns the
        // whole lease and closes it via slot.release in this run's finally.
        mcpEndpoint: slot?.mcpEndpoint ?? null,
        // With more than one run slot per machine, two solo runs of the SAME
        // issue could land on one worker and would otherwise share a workspace
        // path; force the per-slot suffix whenever co-residence is possible.
        // Single-tenant (default) keeps the bare path.
        forceSlotSuffix: (workflow.settings.worker.workerPool?.slotsPerMachine ?? 1) > 1,
        onUpdate: enqueueUpdate,
        fetchIssue: async (current) => {
          const refreshed = await trackerClient.fetchIssuesByIds([current.id]);
          const next = refreshed[0];
          if (!next) throw new Error(`tracker issue missing during active run: ${current.id}`);
          return next;
        },
        ...(trackerClient.transitionIssue && {
          transitionIssue: async (current: Issue, state: string) =>
            trackerClient.transitionIssue?.(current.id, state),
        }),
        ...(trackerClient.commentIssue && {
          commentIssue: async (current: Issue, body: string) =>
            trackerClient.commentIssue?.(current.id, body),
        }),
        subscribeIssueEvents: (listener) => handle.subscribeIssueEvents(listener),
        ...(trackerClient.fetchIssueEvents
          ? {
              fetchIssueEvents: async (sinceTs: string, query: TrackerIssueEventQuery) =>
                handle.fetchIssueEvents(sinceTs, query),
            }
          : {}),
        abortSignal: handle.signal,
      });
      await updateQueue;
      if (claimStoreRuntimeError) throwRuntimeError(claimStoreRuntimeError);
      if (!handle.isActive) return;
      const finalIssue = result.finalIssue ?? (await this.fetchIssueOrSelf(issue, trackerClient));
      if (!handle.isActive) return;
      const remainsActive = issueIsActive(finalIssue, workflow.settings);
      let finishResult: FinishResult | null;
      try {
        finishResult = await this.orchestrator.finishAsync(issue.id, slotIndex, {
          remainsActive,
          retryKind: "continuation",
        });
      } catch (error) {
        this.recordClaimStoreFailure("claim_finish_failed", error);
        return;
      }
      if (!finishResult) {
        this.addEvent("dispatch_skipped", `${issue.identifier} claim_lost_before_finish`);
        return;
      }
      const { entry: finished, exhausted } = finishResult;
      this.recordHistory(
        buildRunHistoryEntry({
          id: runId,
          issue,
          state: finalIssue.state,
          slotIndex,
          agentKind,
          outcome: exhausted ? "exhausted" : "success",
          turnCount: result.turnCount,
          runningEntry: finished,
          workspacePath: result.workspace,
          startedAt,
          endedAt: this.clock.now().toISOString(),
          durationMs: durationMs(startedAt, this.clock.now().toISOString()),
          ...(exhausted ? { error: exhaustionMessage(exhausted) } : {}),
        }),
      );
      const retrySyncError = this.syncRetryTimerSafely(issue.id);
      this.addEvent("run_completed", `${issue.identifier} turns=${result.turnCount}`);
      if (exhausted) this.addEvent("run_exhausted", exhaustionMessage(exhausted));
      if (!remainsActive) await this.reconcileFinishedIssue(finalIssue, finished);
      if (retrySyncError) this.addEvent("poll_error", retrySyncError);
    } catch (error) {
      await updateQueue;
      const runtimeError = error instanceof ClaimStoreRuntimeError ? error : claimStoreRuntimeError;
      if (runtimeError) {
        this.recordClaimStoreFailure(runtimeError.reason, runtimeError.original);
        try {
          await this.orchestrator.abandonClaimAsync(issue.id, slotIndex);
        } catch (abandonError) {
          this.recordClaimStoreFailure("claim_abandon_failed", abandonError);
        }
        return;
      }
      // Classify the worker outcome BEFORE any early return so a run finished
      // externally (e.g. a stall reconciliation aborted it -> the runner throws
      // `agent_run_aborted`) still poisons the worker: a stall-finished run is
      // treated as poison via `handle.reason`, otherwise typed transport faults.
      workerOutcome = handle.reason === "stalled" ? "poison" : classifyWorkerOutcome(error);
      // Skip runs that are no longer active: superseded, finished externally, or
      // released by stop() during shutdown. In the shutdown case the runner
      // rejects with agent_run_aborted; recording it as a failure would emit a
      // run_failed event the TUI renders as a red error banner on Ctrl+C.
      if (!handle.isActive) return;
      let finishResult: FinishResult | null;
      try {
        finishResult = await this.orchestrator.finishAsync(issue.id, slotIndex, {
          remainsActive: true,
          error: errorMessage(error),
          retryKind: "failure",
          terminal: error instanceof AcceptanceExhaustedError,
        });
      } catch (finishError) {
        this.recordClaimStoreFailure("claim_finish_failed", finishError);
        return;
      }
      if (!finishResult) {
        this.addEvent("dispatch_skipped", `${issue.identifier} claim_lost_before_finish`);
        return;
      }
      const { entry: finished, exhausted } = finishResult;
      this.recordHistory(
        buildRunHistoryEntry({
          id: runId,
          issue,
          slotIndex,
          agentKind,
          outcome: exhausted ? "exhausted" : "failed",
          turnCount: finished.turnCount,
          runningEntry: finished,
          startedAt,
          endedAt: this.clock.now().toISOString(),
          durationMs: durationMs(startedAt, this.clock.now().toISOString()),
          error: errorMessage(error),
          fallbackLastEvent: "turn_failed",
        }),
      );
      const retrySyncError = this.syncRetryTimerSafely(issue.id);
      this.addEvent("run_failed", `${issue.identifier} ${errorMessage(error)}`);
      if (exhausted) this.addEvent("run_exhausted", exhaustionMessage(exhausted));
      if (retrySyncError) this.addEvent("poll_error", retrySyncError);
    } finally {
      handle.release();
      if (slot) {
        // A stall reconciliation force-finished this run (handle.reason='stalled').
        // The CATCH path already poisons on a rejected runner, but a runner that
        // ignores the abort - or races to a SUCCESSFUL resolve after finishExternally -
        // takes the success path's early return with workerOutcome still 'healthy'. Poison
        // the worker here, BEFORE settling, whenever the run was stall-finished,
        // independent of whether the runner resolved or rejected: a stalled worker must
        // never be released healthy and reused.
        if (handle.reason === "stalled") workerOutcome = "poison";
        // Settle the slot exactly once: close THIS slot's endpoint (a no-op in
        // STEP 1's null-endpoint passthrough) THEN settle the wrapped lease. Lease
        // ops are leaseId + settled + worker-state guarded inside the pool, so a stale
        // generation's late resolve is a no-op that never touches inFlight.
        if (workerOutcome === "poison") {
          await slot.fail("worker_poisoned");
        } else {
          await slot.release("healthy");
        }
      }
      await this.settleStoppedClaim(handle, issue.id, slotIndex);
    }
  }

  private markStoppedClaimSettlementPending(handle: ActiveRunHandle): void {
    if (handle.abandonClaimOnSettlement) return;
    this.pendingStoppedClaimSettlements += 1;
  }

  private async settleStoppedClaim(
    handle: ActiveRunHandle,
    issueId: string,
    slotIndex: number,
  ): Promise<void> {
    if (!handle.abandonClaimOnSettlement) return;
    handle.abandonClaimOnSettlement = false;
    try {
      await this.orchestrator.abandonClaimAsync(issueId, slotIndex);
    } catch (error) {
      const message = `claim_abandon_failed ${errorMessage(error)}`;
      if (this.appStatus !== "error") {
        this.appStatus = "error";
        this.lastError = redactDiagnosticText(message);
      }
      this.addEvent("poll_error", message);
    } finally {
      this.pendingStoppedClaimSettlements = Math.max(0, this.pendingStoppedClaimSettlements - 1);
      this.stopClaimOwnerHeartbeatIfIdle();
    }
  }

  private async fetchIssueOrSelf(
    issue: Issue,
    trackerClient: RuntimeTrackerClient,
  ): Promise<Issue> {
    const refreshed = await trackerClient.fetchIssuesByIds([issue.id]);
    return refreshed[0] ?? issue;
  }

  private async reloadWorkflowIfConfigured(): Promise<void> {
    if (!this.input.reloadWorkflow) return;
    const prevWorkerPool = this.input.workflow.settings.worker.workerPool;
    try {
      if (!(await workflowFileChanged(this.input.workflow))) return;
      const previous = this.input.workflow;
      const workflow = await this.input.reloadWorkflow();
      if (workflow === previous || workflowStampsEqual(previous.stamp, workflow.stamp)) return;
      // One worker host must keep one stable reverse-tunnel target for every
      // co-resident run. Changing the dedicated MCP listener while runs are live
      // would temporarily create a second host tunnel and invalidate tunnel-cap
      // accounting, so this fixed listener is restart-only.
      if (workflow.settings.server.mcpPort !== previous.settings.server.mcpPort) {
        throw new Error("server.mcp_port changed after startup; restart Lorenz to apply");
      }
      // Enforce the SAME slots-per-machine co-residence gate the daemon runs at
      // startup. The startup gate runs ONCE; without this a live daemon could
      // reload max_in_flight 1 -> >1 WITHOUT the per-run-endpoint capability OR the
      // co_residence opt-in, silently widening the shared-machine blast radius the
      // startup gate rejects. Throwing here lands in the catch below: last-good
      // settings are KEPT (not applied, the live pool is NOT reconciled onto the
      // unsafe settings) and a workflow_reload_failed event carries the gate's
      // message - mirroring the anti-double-capacity guard behavior.
      const gateMessage = checkSlotsPerMachineGate(
        workflow.settings.worker.workerPool,
        this.coordinator?.capabilities,
      );
      if (gateMessage !== null) throw new Error(gateMessage);
      // Construct the replacement tracker before mutating the live pool. Client construction is
      // fallible, while a successful pool reconcile may begin provisioning or draining that
      // cannot be reversed by applying the previous settings again.
      const previousClient = this.client;
      const nextClient =
        !this.input.client && this.input.clientFactory
          ? this.input.clientFactory(workflow.settings)
          : previousClient;

      // The coordinator (and its pool) is a reload-surviving singleton. The pool is the single
      // dispatch path, so parsed settings carry a worker_pool even when the workflow omits the
      // block. The disabled fallback handles settings objects built outside parseConfig.
      let nextPool: WorkerPoolSettings | undefined;
      if (this.coordinator) {
        nextPool =
          workflow.settings.worker.workerPool ?? disabledWorkerPoolSettings(prevWorkerPool);
        if (nextPool) {
          await this.coordinator.reconcile(nextPool);
        }
      }
      const clientChanged = nextClient !== previousClient;
      this.input.workflow = workflow;
      this.orchestrator.settings = workflow.settings;
      this.client = nextClient;
      if (clientChanged) this.issueEventRecoveryWarningIssued = false;
      if (clientChanged && this.changeStreamEnabled) {
        const compatibleEventSource = trackerEventSourcesCompatible(previous, workflow);
        if (compatibleEventSource) {
          // The replacement reaches the same tracker namespace, so move both live delivery and
          // recovery together while issue/status reads remain pinned to the run's original client.
          for (const handle of this.activeRuns.values()) {
            handle.rebindIssueEventClient(previousClient, nextClient);
          }
        }
        if (compatibleEventSource || !this.hasActiveIssueEventClient(previousClient)) {
          await this.closeChangeStream(previousClient);
        }
        // An incompatible source stays exclusive until its active runs settle. The current
        // client continues pull polling and opens its feed as soon as the retained source closes.
        if (!this.hasActiveIssueEventClientOtherThan(nextClient)) {
          void this.openChangeStream(nextClient);
        }
      } else if (clientChanged && !this.hasActiveRunsForTrackerClient(previousClient)) {
        await this.closeChangeStream(previousClient);
      }
      this.addEvent("workflow_reloaded", workflow.path);
    } catch (error) {
      // Keeps last-good settings. errorMessage(error) already surfaces the
      // anti-double-capacity guard message so operators learn why a reload that
      // tried to enable the pool alongside ssh_hosts did not take effect.
      this.addEvent("workflow_reload_failed", errorMessage(error));
    }
  }

  private async reconcileTrackedIssues(): Promise<ReconcileOutcome> {
    const snapshot = await this.orchestrator.snapshotAsync();
    const empty: ReconcileOutcome = { dueRetryCandidates: [], retryTimerIssues: [] };
    const dueRetryIds = new Set<string>();
    const mixedOwnershipIssueIds = new Set<string>();
    const tracked = new Map<
      string,
      {
        kind: "claim" | "retry" | "exhausted";
        identifier: string;
        trackerClient: RuntimeTrackerClient;
        workflow: WorkflowDefinition;
        workerHost?: string | null | undefined;
        workspacePath?: string | null | undefined;
      }
    >();
    const track = (
      issueId: string,
      meta: {
        kind: "claim" | "retry" | "exhausted";
        identifier: string;
        trackerClient: RuntimeTrackerClient;
        workflow: WorkflowDefinition;
        workerHost?: string | null | undefined;
        workspacePath?: string | null | undefined;
      },
    ): void => {
      if (mixedOwnershipIssueIds.has(issueId)) return;
      const existing = tracked.get(issueId);
      if (
        existing &&
        (existing.trackerClient !== meta.trackerClient || existing.workflow !== meta.workflow)
      ) {
        tracked.delete(issueId);
        mixedOwnershipIssueIds.add(issueId);
        return;
      }
      tracked.set(issueId, meta);
    };
    // Reserving (in-acquire) slots are tracked host-less so an issue that goes
    // terminal mid-acquire is still aborted and cleaned up; running/retrying
    // entries below override with their richer metadata when present.
    for (const entry of snapshot.reserving) {
      if (!(await this.orchestrator.ownsClaimAsync(entry.issueId, entry.slotIndex))) continue;
      const handle = this.activeRuns.get(slotKey(entry.issueId, entry.slotIndex));
      track(entry.issueId, {
        kind: "claim",
        identifier: entry.identifier,
        trackerClient: handle?.trackerClient ?? this.client,
        workflow: handle?.workflow ?? this.workflow,
        workerHost: null,
        workspacePath: null,
      });
    }
    for (const entry of snapshot.running) {
      if (!(await this.orchestrator.ownsClaimAsync(entry.issue.id, entry.slotIndex))) continue;
      const handle = this.activeRuns.get(slotKey(entry.issue.id, entry.slotIndex));
      track(entry.issue.id, {
        kind: "claim",
        identifier: entry.issue.identifier,
        trackerClient: handle?.trackerClient ?? this.client,
        workflow: handle?.workflow ?? this.workflow,
        workerHost: entry.workerHost,
        workspacePath: entry.workspacePath,
      });
    }
    for (const entry of snapshot.retrying) {
      if (this.retrySnapshotIsDue(entry)) dueRetryIds.add(entry.issueId);
      if (tracked.has(entry.issueId) || mixedOwnershipIssueIds.has(entry.issueId)) continue;
      track(entry.issueId, {
        kind: "retry",
        identifier: entry.identifier,
        trackerClient: this.client,
        workflow: this.workflow,
        workerHost: entry.workerHost,
        workspacePath: entry.workspacePath,
      });
    }
    for (const issueId of mixedOwnershipIssueIds) {
      this.addEvent("reconcile_refresh_failed", `mixed tracker ownership for issue ${issueId}`);
    }
    for (const entry of snapshot.exhausted ?? []) {
      if (tracked.has(entry.issueId) || mixedOwnershipIssueIds.has(entry.issueId)) continue;
      track(entry.issueId, {
        kind: "exhausted",
        identifier: entry.identifier,
        trackerClient: this.client,
        workflow: this.workflow,
        workerHost: entry.workerHost,
        workspacePath: entry.workspacePath,
      });
    }
    if (tracked.size === 0) return empty;
    const acceptedIssueIds = new Set(
      snapshot.running
        .filter((entry) => entry.acceptance?.phase === "accepted")
        .map((entry) => entry.issue.id),
    );

    const trackedByClient = new Map<RuntimeTrackerClient, string[]>();
    for (const [issueId, meta] of tracked) {
      const issueIds = trackedByClient.get(meta.trackerClient) ?? [];
      issueIds.push(issueId);
      trackedByClient.set(meta.trackerClient, issueIds);
    }
    const refreshed: Issue[] = [];
    const completedRefreshIds = new Set<string>();
    for (const [trackerClient, issueIds] of trackedByClient) {
      try {
        const requestedIds = new Set(issueIds);
        const issues = await trackerClient.fetchIssuesByIds(issueIds);
        refreshed.push(...issues.filter((issue) => requestedIds.has(issue.id)));
        issueIds.forEach((issueId) => completedRefreshIds.add(issueId));
      } catch (error) {
        this.addEvent("reconcile_refresh_failed", errorMessage(error));
      }
    }
    const refreshedIds = new Set(refreshed.map((issue) => issue.id));
    const outcome: ReconcileOutcome = { dueRetryCandidates: [], retryTimerIssues: [] };
    for (const issue of refreshed) {
      const meta = tracked.get(issue.id);
      if (!meta) continue;
      const settings = meta.workflow.settings;
      // Lorenz moved this issue itself and the run is wrapping up: stopping its session, running
      // after_run. Its own completion path does the rest; stall detection covers one that hangs.
      if (acceptedIssueIds.has(issue.id)) continue;
      const active = issueIsActive(issue, settings);
      const routed = routedToThisWorker(issue, settings);
      if (active && routed && !issueHasOpenBlockers(issue, settings)) {
        if (meta.kind === "exhausted") {
          await this.rearmExhaustedOnStateChange(issue);
          continue;
        }
        await this.orchestrator.refreshRunningIssueAsync(issue);
        if (dueRetryIds.has(issue.id)) outcome.dueRetryCandidates.push(issue);
        else outcome.retryTimerIssues.push(issue);
        continue;
      }
      await this.reconcileStoppedIssue(issue, meta.identifier, meta.workerHost, settings);
    }
    for (const [issueId, meta] of tracked.entries()) {
      if (!completedRefreshIds.has(issueId) || refreshedIds.has(issueId)) continue;
      if (!(await this.releaseTrackedIssue(issueId, { outcome: "canceled", reason: "missing" })))
        continue;
      this.addEvent("run_reconciled", `${meta.identifier} missing`);
    }
    return outcome;
  }

  private async reconcileStalledRuns(): Promise<void> {
    // Let already-settled runner and run-claim continuations finish before acting on a stale snapshot.
    await Promise.resolve();
    await Promise.resolve();
    for (const snapshotEntry of (await this.orchestrator.snapshotAsync()).running) {
      if (
        !(await this.orchestrator.ownsClaimAsync(snapshotEntry.issue.id, snapshotEntry.slotIndex))
      )
        continue;
      const currentEntry = await this.runningEntry(snapshotEntry.issue.id, snapshotEntry.slotIndex);
      if (!currentEntry) continue;
      const key = slotKey(currentEntry.issue.id, currentEntry.slotIndex);
      const activeHandle = this.activeRuns.get(key);
      const effective = settingsForIssueState(
        activeHandle?.workflow.settings ?? this.workflow.settings,
        currentEntry.issue.state,
      );
      const agent = effective.agents[currentEntry.agentKind];
      if (!agent) throw new Error(`agents.${currentEntry.agentKind} is required`);
      const timeoutMs = agent.stallTimeoutMs;
      if (timeoutMs <= 0) continue;
      const lastActivity = currentEntry.lastAgentTimestamp ?? currentEntry.startedAt;
      const elapsedMs = this.clock.now().getTime() - lastActivity.getTime();
      if (elapsedMs <= timeoutMs) continue;

      const runId =
        activeHandle?.runId ?? `stalled-${currentEntry.issue.id}-${currentEntry.slotIndex}`;
      const error = `agent_stalled after ${timeoutMs}ms`;
      const entry = await this.runningEntry(snapshotEntry.issue.id, snapshotEntry.slotIndex);
      if (!entry) continue;
      let finishResult: FinishResult | null;
      try {
        finishResult = await this.orchestrator.finishAsync(entry.issue.id, entry.slotIndex, {
          remainsActive: true,
          error,
          retryKind: "failure",
        });
      } catch (finishError) {
        this.recordClaimStoreFailure("claim_finish_failed", finishError);
        continue;
      }
      if (!finishResult) {
        activeHandle?.finishExternally();
        this.addEvent("dispatch_skipped", `${entry.identifier} claim_lost_before_finish`);
        continue;
      }
      const { exhausted } = finishResult;
      activeHandle?.finishExternally("stalled");
      const endedAt = this.clock.now().toISOString();
      this.recordHistory(
        buildRunHistoryEntry({
          id: runId,
          issue: entry.issue,
          issueIdentifier: entry.identifier,
          slotIndex: entry.slotIndex,
          agentKind: entry.agentKind,
          outcome: exhausted ? "exhausted" : "stalled",
          turnCount: entry.turnCount,
          runningEntry: entry,
          startedAt: entry.startedAt.toISOString(),
          endedAt,
          durationMs: durationMs(entry.startedAt.toISOString(), endedAt),
          error,
          fallbackLastEvent: "agent_stalled",
        }),
      );
      const retrySyncError = this.syncRetryTimerSafely(entry.issue.id);
      this.addEvent("run_stalled", `${entry.identifier} ${error}`);
      if (exhausted) this.addEvent("run_exhausted", exhaustionMessage(exhausted));
      if (retrySyncError) this.addEvent("poll_error", retrySyncError);
    }
  }

  private async reconcileFinishedIssue(issue: Issue, finished: RunningEntry): Promise<void> {
    await this.reconcileStoppedIssue(issue, finished.identifier, finished.workerHost);
  }

  private async reconcileStoppedIssue(
    issue: Issue,
    fallbackIdentifier?: string | null,
    workerHost?: string | null,
    settings: WorkflowDefinition["settings"] = this.workflow.settings,
  ): Promise<void> {
    const reason = reconciliationStopReason(issue, settings);
    const finished =
      isTerminalState(issue.state, settings.tracker.terminalStates) &&
      issue.stateType !== "canceled";
    const outcome = finished ? "success" : "canceled";
    if (!(await this.releaseTrackedIssue(issue.id, { outcome, reason, issue }))) return;
    const identifier = issue.identifier || fallbackIdentifier || issue.id;
    if (!isTerminalState(issue.state, settings.tracker.terminalStates)) {
      this.addEvent("run_reconciled", `${identifier} ${reason}`);
      return;
    }
    try {
      await this.removeIssueWorkspaces(settings, identifier, workerHost, issue);
      this.addEvent("workspace_cleanup", `${identifier} ${reason}`);
    } catch (error) {
      const message = `workspace_cleanup_failed ${errorMessage(error)}`;
      this.markRuntimeError(message);
      this.addEvent("poll_error", message);
    }
  }

  /**
   * Drop every claim on an issue and stop its runs. Runs cut short here never reach their own
   * completion path, so they are recorded now; otherwise work that finished between two polls
   * would leave no trace in run history.
   */
  private async releaseTrackedIssue(
    issueId: string,
    stopped: { outcome: "success" | "canceled"; reason: string; issue?: Issue },
  ): Promise<boolean> {
    const stoppedRuns = this.orchestrator
      .snapshot()
      .running.filter((entry) => entry.issue.id === issueId)
      .flatMap((entry) => {
        const handle = this.activeRuns.get(slotKey(issueId, entry.slotIndex));
        return handle ? [{ entry, runId: handle.runId }] : [];
      });
    try {
      await this.orchestrator.cleanupIssueAsync(issueId);
    } catch (error) {
      this.recordClaimStoreFailure("claim_cleanup_failed", error);
      return false;
    }
    this.abortIssueRuns(issueId);
    const endedAt = this.clock.now().toISOString();
    for (const { entry, runId } of stoppedRuns) {
      const startedAt = entry.startedAt.toISOString();
      this.recordHistory(
        buildRunHistoryEntry({
          id: runId,
          issue: stopped.issue ?? entry.issue,
          issueIdentifier: entry.identifier,
          slotIndex: entry.slotIndex,
          agentKind: entry.agentKind,
          outcome: stopped.outcome,
          turnCount: entry.turnCount,
          runningEntry: entry,
          startedAt,
          endedAt,
          durationMs: durationMs(startedAt, endedAt),
          ...(stopped.outcome === "canceled" && { error: `stopped: ${stopped.reason}` }),
        }),
      );
    }
    this.clearRetryTimer(issueId);
    this.exhaustedStates.delete(issueId);
    return true;
  }

  /**
   * Moving an exhausted issue to a different active state is an operator asking for another go.
   * The state is compared with the one first observed after exhaustion rather than the one the run
   * started in, because an agent commonly moves the issue itself (Todo -> In Progress) mid-run.
   */
  private async rearmExhaustedOnStateChange(issue: Issue): Promise<void> {
    const observed = this.exhaustedStates.get(issue.id);
    if (observed === undefined) {
      this.exhaustedStates.set(issue.id, issue.state);
      return;
    }
    if (observed !== issue.state) await this.rearmExhaustedIssue(issue.id, "state_changed");
  }

  /** Releases an exhausted issue so the next eligibility pass can dispatch it with a full budget. */
  private async rearmExhaustedIssue(issueId: string, reason: string): Promise<void> {
    this.exhaustedStates.delete(issueId);
    const entry = this.orchestrator.snapshot().exhausted.find((item) => item.issueId === issueId);
    if (!entry) return;
    try {
      await this.orchestrator.clearExhaustedAsync(issueId);
      this.addEvent("run_rearmed", `${entry.identifier} ${reason}`);
    } catch (error) {
      this.recordClaimStoreFailure("claim_rearm_failed", error);
    }
  }

  private async runningEntry(
    issueId: string,
    slotIndex: number,
  ): Promise<RunningEntry | undefined> {
    return (await this.orchestrator.snapshotAsync()).running.find(
      (entry) => entry.issue.id === issueId && entry.slotIndex === slotIndex,
    );
  }

  // Cleanup is driven by what is actually on disk: list existing per-issue workspace
  // directories and look up just those issues, instead of enumerating every terminal
  // issue the tracker has ever seen (which scales with project history, not with
  // leftover workspaces, and can blow the tracker request budget on large projects).
  private async cleanupTerminalWorkspacesOnce(): Promise<void> {
    if (this.startupCleanupDone) return;
    this.startupCleanupDone = true;
    if (!this.input.listIssueWorkspaces) return;
    try {
      const identifiers = await this.input.listIssueWorkspaces(this.workflow.settings);
      if (identifiers.length === 0) return;
      const issues = await this.client.fetchIssuesByIds(identifiers);
      let cleaned = 0;
      for (const issue of issues) {
        if (!isTerminalState(issue.state, this.workflow.settings.tracker.terminalStates)) continue;
        await this.removeIssueWorkspaces(
          this.workflow.settings,
          issue.identifier,
          undefined,
          issue,
        );
        cleaned += 1;
      }
      if (cleaned > 0) this.addEvent("startup_workspace_cleanup", `terminal=${cleaned}`);
    } catch (error) {
      this.addEvent("startup_workspace_cleanup_failed", errorMessage(error));
    }
  }

  private abortIssueRuns(issueId: string): void {
    for (const [key, handle] of this.activeRuns.entries()) {
      if (!key.startsWith(`${issueId}:`)) continue;
      handle.finishExternally();
    }
  }

  private syncRetryTimer(issueId: string): void {
    const retry = this.orchestrator.snapshot().retrying.find((entry) => entry.issueId === issueId);
    this.syncRetryTimerEntry(issueId, retry);
  }

  private retrySnapshotIsDue(retry: RetrySnapshotEntry): boolean {
    return this.clock.monotonicMs() >= retry.monotonicDeadlineMs;
  }

  private syncRetryTimerEntry(issueId: string, retry: RetrySnapshotEntry | undefined): void {
    if (!retry) {
      this.clearRetryTimer(issueId);
      return;
    }
    this.retryScheduler.sync(runtimeRetryEntry(retry), (scheduled) => {
      try {
        const current = this.orchestrator
          .snapshot()
          .retrying.find((entry) => entry.issueId === scheduled.issueId);
        if (
          !current ||
          current.attempt !== scheduled.attempt ||
          current.dueAtIso !== scheduled.dueAtIso
        ) {
          return;
        }
        this.addEvent(
          "retry_timer_due",
          `${scheduled.issueIdentifier} attempt=${scheduled.attempt}`,
        );
        if (this.pollInProgress) {
          this.queuePendingPoll({}, true);
          return;
        }
        this.pollOnce().catch((error) => {
          this.recordRetryTimerError(error);
        });
      } catch (error) {
        this.recordRetryTimerError(error);
      }
    });
  }

  private clearRetryTimer(issueId: string): void {
    this.retryScheduler.clear(issueId);
  }

  private syncRetryTimersForIssues(issues: Issue[]): void {
    const retryByIssueId = new Map<string, RetrySnapshotEntry>();
    for (const retry of this.orchestrator.snapshot().retrying) {
      if (!retryByIssueId.has(retry.issueId)) retryByIssueId.set(retry.issueId, retry);
    }
    for (const issue of issues) this.syncRetryTimerEntry(issue.id, retryByIssueId.get(issue.id));
  }

  private recordHistory(entry: RuntimeRunHistoryEntry): void {
    this.projection.recordRunHistory(redactDiagnosticValue(entry));
  }

  private recordRetryTimerError(error: unknown): void {
    const message = errorMessage(error);
    this.markRuntimeError(message);
    this.addEvent("retry_timer_error", message);
  }

  private recordClaimStoreFailure(reason: string, error: unknown): void {
    const message = `${reason} ${errorMessage(error)}`;
    this.markRuntimeError(message);
    this.addEvent("poll_error", message);
  }

  private syncRetryTimerSafely(issueId: string): string | null {
    try {
      this.syncRetryTimer(issueId);
      return null;
    } catch (error) {
      const message = `retry_timer_sync_failed ${errorMessage(error)}`;
      this.markRuntimeError(message);
      return message;
    }
  }

  private markRuntimeError(message: string): void {
    if (this.appStatus !== "error") {
      this.appStatus = "error";
      this.lastError = redactDiagnosticText(message);
    }
  }

  private addEvent(type: RuntimeEventType, message: string): void {
    const safeMessage = redactDiagnosticText(message);
    const event = { type, message: safeMessage, at: this.clock.now().toISOString() };
    this.projection.recordEvent(event);
    void this.appendLogEvent(this.workflow.settings.logging.logFile, {
      at: event.at,
      event: type,
      message: safeMessage,
    }).catch((err) => {
      process.stderr.write(`appendLogEvent failed: ${err}\n`);
    });
    this.emit();
  }

  private async removeIssueWorkspaces(
    settings: WorkflowDefinition["settings"],
    issueIdentifier?: string | null,
    workerHost?: string | null,
    issue?: Issue,
  ): Promise<void> {
    if (this.input.removeIssueWorkspaces) {
      return this.input.removeIssueWorkspaces(settings, issueIdentifier, workerHost, issue, {
        onHookEvent: (message) =>
          this.addEvent(
            "hook_execution",
            hookExecutionRuntimeMessage(issue?.identifier ?? issueIdentifier ?? "unknown", message),
          ),
      });
    }
    throw new Error("runtime_adapter_missing: removeIssueWorkspaces");
  }

  private async appendLogEvent(
    logFile: string | null | undefined,
    event: Record<string, unknown>,
  ): Promise<void> {
    if (!logFile) return;
    if (this.input.appendLogEvent) return this.input.appendLogEvent(logFile, event);
  }

  private emit(): void {
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = this.snapshot();
    } catch (error) {
      if (this.appStatus === "error") return;
      throw error;
    }
    for (const listener of this.listeners) listener(snapshot);
  }

  requestRefresh(): {
    requested_at: string;
    queued: boolean;
    coalesced: boolean;
    operations: string[];
  } {
    if (this.stopped) throw new Error("runtime_stopped");
    const coalesced = this.pollStatus === "checking";
    if (!coalesced) {
      this.pollOnce().catch((error) => {
        this.lastError = redactDiagnosticText(errorMessage(error));
        this.addEvent("refresh_error", this.lastError);
      });
    }
    return {
      requested_at: this.clock.now().toISOString(),
      queued: true,
      coalesced,
      operations: ["poll", "reconcile"],
    };
  }
}

interface BuildRunHistoryEntryInput {
  id: string;
  issue: Issue;
  issueIdentifier?: string | undefined;
  state?: RuntimeRunHistoryEntry["state"];
  slotIndex: number;
  agentKind: AgentKind;
  outcome: RuntimeRunOutcome;
  turnCount: number;
  runningEntry?: RunningEntry | undefined;
  workspacePath?: RuntimeRunHistoryEntry["workspacePath"];
  startedAt: string;
  endedAt: string;
  durationMs: number;
  error?: string | undefined;
  fallbackLastEvent?: RuntimeRunHistoryEntry["lastEvent"];
}

function buildRunHistoryEntry(input: BuildRunHistoryEntryInput): RuntimeRunHistoryEntry {
  const entry = input.runningEntry;
  const workspacePath = "workspacePath" in input ? input.workspacePath : entry?.workspacePath;

  return {
    id: input.id,
    issueId: input.issue.id,
    issueIdentifier: input.issueIdentifier ?? input.issue.identifier,
    issueTitle: input.issue.title,
    state: "state" in input ? input.state : input.issue.state,
    slotIndex: input.slotIndex,
    ensembleSize: entry?.ensembleSize,
    agentKind: input.agentKind,
    outcome: input.outcome,
    turnCount: input.turnCount,
    sessionId: entry?.sessionId,
    executorPid: entry?.executorPid,
    workspacePath,
    workerHost: entry?.workerHost,
    usageTotals: entry?.usageTotals,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs: input.durationMs,
    ...(input.error !== undefined ? { error: redactDiagnosticText(input.error) } : {}),
    lastEvent: entry?.lastAgentEvent ?? input.fallbackLastEvent,
    lastMessage: redactDiagnosticValue(entry?.lastAgentMessage),
    lastEventAt: entry?.lastAgentTimestamp?.toISOString() ?? null,
    retryAttempt: entry?.retryAttempt,
    ...(entry?.acceptance && { acceptance: redactAcceptance(entry.acceptance) }),
  };
}

function runtimeRunningEntry(entry: RunningEntry, runId: string | undefined): RuntimeRunningEntry {
  return {
    runId,
    issueId: entry.issue.id,
    issueIdentifier: entry.identifier,
    issueUrl: entry.issue.url ?? null,
    issueTitle: entry.issue.title,
    state: entry.issue.state,
    slotIndex: entry.slotIndex,
    ensembleSize: entry.ensembleSize,
    agentKind: entry.agentKind,
    sessionId: entry.sessionId,
    executorPid: entry.executorPid,
    workerHost: entry.workerHost,
    turnCount: entry.turnCount,
    startedAt: entry.startedAt.toISOString(),
    lastEvent: entry.lastAgentEvent,
    lastMessage: redactDiagnosticValue(entry.lastAgentMessage),
    lastEventAt: entry.lastAgentTimestamp?.toISOString() ?? null,
    toolCallCount: entry.toolCallCount ?? 0,
    workspacePath: entry.workspacePath,
    usageTotals: { ...entry.usageTotals },
    retryAttempt: entry.retryAttempt,
    ...(entry.acceptance && { acceptance: redactAcceptance(entry.acceptance) }),
  };
}

function redactAcceptance(report: AcceptanceReport): AcceptanceReport {
  return redactDiagnosticValue(report);
}

function liveSnapshotUsageTotals(
  usageTotals: UsageTotals,
  running: RunningEntry[],
  now: Date,
): UsageTotals {
  const activeSeconds = running.reduce(
    (total, entry) => total + Math.max(0, (now.getTime() - entry.startedAt.getTime()) / 1000),
    0,
  );
  return {
    ...usageTotals,
    secondsRunning: usageTotals.secondsRunning + activeSeconds,
  };
}

function runtimeRetryEntry(entry: {
  issueId: string;
  identifier: string;
  issueUrl?: string | null | undefined;
  attempt: number;
  dueAtIso: string;
  monotonicDeadlineMs: number;
  error?: string | undefined;
  slotIndex?: number | undefined;
  workerHost?: string | null | undefined;
  workspacePath?: string | null | undefined;
}): RuntimeRetryEntry {
  return {
    issueId: entry.issueId,
    issueIdentifier: entry.identifier,
    issueUrl: entry.issueUrl ?? null,
    attempt: entry.attempt,
    dueAtIso: entry.dueAtIso,
    monotonicDeadlineMs: entry.monotonicDeadlineMs,
    ...(entry.error !== undefined ? { error: redactDiagnosticText(entry.error) } : {}),
    ...(entry.slotIndex !== undefined ? { slotIndex: entry.slotIndex } : {}),
    ...(entry.workerHost !== undefined ? { workerHost: entry.workerHost } : {}),
    ...(entry.workspacePath !== undefined ? { workspacePath: entry.workspacePath } : {}),
  };
}

function runtimeExhaustedEntry(entry: {
  issueId: string;
  identifier: string;
  issueUrl?: string | null | undefined;
  slotIndex: number;
  attempts: number;
  maxRetryAttempts: number;
  exhaustedAtIso: string;
  error?: string | undefined;
  workerHost?: string | null | undefined;
  workspacePath?: string | null | undefined;
}): RuntimeExhaustedEntry {
  return {
    issueId: entry.issueId,
    issueIdentifier: entry.identifier,
    issueUrl: entry.issueUrl ?? null,
    slotIndex: entry.slotIndex,
    attempts: entry.attempts,
    maxRetryAttempts: entry.maxRetryAttempts,
    exhaustedAtIso: entry.exhaustedAtIso,
    ...(entry.error !== undefined ? { error: redactDiagnosticText(entry.error) } : {}),
    ...(entry.workerHost !== undefined ? { workerHost: entry.workerHost } : {}),
    ...(entry.workspacePath !== undefined ? { workspacePath: entry.workspacePath } : {}),
  };
}

function exhaustionMessage(entry: {
  identifier: string;
  attempts: number;
  maxRetryAttempts: number;
  error?: string | undefined;
}): string {
  const base = `${entry.identifier} attempts=${entry.attempts} max_retries=${entry.maxRetryAttempts}`;
  return entry.error ? `${base} ${entry.error}` : base;
}

function agentUpdateRuntimeMessage(issueIdentifier: string, update: AgentUpdate): string {
  if (update.type === "acceptance") {
    return `${issueIdentifier} ${redactDiagnosticText(acceptanceSummary(update.message))}`;
  }
  if (update.type !== "hook_execution") return `${issueIdentifier} ${update.type}`;
  return hookExecutionRuntimeMessage(issueIdentifier, update.message);
}

function hookExecutionRuntimeMessage(
  issueIdentifier: string,
  message: HookExecutionMessage,
): string {
  const hookName = message.hookName ?? "hook";
  const parts = [
    `${issueIdentifier} ${hookName} hook ${message.status}`,
    `command=${inlineLogValue(message.command)}`,
  ];
  if (message.exitCode !== undefined) parts.push(`exit_code=${message.exitCode ?? "unknown"}`);
  if (message.error) {
    const suffix = message.errorTruncated ? " (truncated)" : "";
    parts.push(`error=${inlineLogValue(message.error)}${suffix}`);
  }
  if (message.output) {
    const suffix = message.outputTruncated ? " (truncated)" : "";
    parts.push(`output=${inlineLogValue(message.output)}${suffix}`);
  }
  return parts.join(" ");
}

function inlineLogValue(value: string): string {
  return JSON.stringify(value.replace(/\s+/g, " ").trim());
}

async function delay(clock: ClockPort, ms: number, stopped: () => boolean): Promise<void> {
  const stepMs = Math.min(Math.max(ms, 25), 250);
  let remaining = ms;
  while (remaining > 0 && !stopped()) {
    await new Promise<void>((resolve) => clock.setTimeout(resolve, Math.min(stepMs, remaining)));
    remaining -= stepMs;
  }
}

/**
 * Decide whether a replacement client addresses the same tracker namespace. State and dispatch
 * policy may change without moving issues, while connection, credential, assignee, and provider
 * options can select a different backend, workspace, project, or channel set.
 */
function trackerEventSourcesCompatible(
  previous: WorkflowDefinition,
  replacement: WorkflowDefinition,
): boolean {
  const left = previous.settings.tracker;
  const right = replacement.settings.tracker;
  return (
    left.kind === right.kind &&
    left.endpoint === right.endpoint &&
    left.apiKey === right.apiKey &&
    left.assignee === right.assignee &&
    isDeepStrictEqual(left.options, right.options)
  );
}

function missingRuntimeClient(): RuntimeTrackerClient {
  throw new Error("runtime tracker client or clientFactory is required");
}

/**
 * Builds a disabled-equivalent of the prior worker-pool settings so a reload that REMOVES the
 * `worker.worker_pool` block (next === undefined) can still reconcile the live pool to a drain
 * rather than leaking it. Preserves `drainDeadlineMs` from the prior settings so the drain
 * honors the operator's configured deadline. Returns `undefined` when there were no prior
 * settings (nothing to drain).
 */
function disabledWorkerPoolSettings(
  prev: WorkerPoolSettings | undefined,
): WorkerPoolSettings | undefined {
  if (!prev) return undefined;
  // A bare spread would copy the enumerable `maxInFlight` getter as a plain data property that
  // could drift from `slotsPerMachine`; strip it and re-install the derived accessor, matching
  // the config package's parse/clone paths.
  const { maxInFlight: _maxInFlight, ...rest } = prev;
  return withDerivedMaxInFlight({ ...rest, enabled: false });
}

/**
 * Wraps a bare {@link WorkerPool} in a null-endpoint passthrough {@link DispatchCoordinator} so the
 * runtime drives every run through the uniform coordinator surface while a bare-pool injection
 * stays byte-identical at the runtime boundary. The null manager mints nothing
 * (`perRunClaimEnforcement=false`, every `RunSlot.mcpEndpoint=null`), so this is a passthrough over
 * the pool: `acquireRunSlot` delegates to `pool.acquire`, settle delegates straight to the
 * `WorkerLease`, and `reconcile`/`drain`/`governs`/`canAcquire` forward verbatim. Returns
 * `undefined` when no pool is supplied (the static/local path).
 *
 * `settings` only needs to satisfy the coordinator's constructor; this wrapper does
 * not read it past construction (the pool owns live settings), so the live `worker.workerPool`
 * settings are passed when present and a disabled placeholder otherwise.
 */
function wrapWorkerPoolInCoordinator(
  pool: WorkerPool | undefined,
  settings: WorkflowDefinition["settings"],
): DispatchCoordinator | undefined {
  if (!pool) return undefined;
  // A bare workerPool is only ever injected alongside a configured `worker.worker_pool`
  // block, so its settings are present in practice. The disabled placeholder is a
  // defensive fallback for the never-in-practice case; STEP 1's coordinator does
  // not read `settings` past construction (the pool owns live settings), so the
  // exact values are irrelevant to behavior - only the shape must satisfy the
  // constructor.
  const workerPoolSettings: WorkerPoolSettings =
    settings.worker.workerPool ??
    withDerivedMaxInFlight({
      enabled: false,
      driver: "fake",
      min: 0,
      max: 0,
      warm: 0,
      slotsPerMachine: 1,
      ttlMs: 0,
      idleReapMs: 0,
      acquireTimeoutMs: 0,
      reapIntervalMs: 0,
      staleHeartbeatMs: 0,
      drainDeadlineMs: 0,
    });
  return createDispatchCoordinator({
    pool,
    mcpEndpointManager: nullEndpointManager,
    settings: workerPoolSettings,
  });
}
