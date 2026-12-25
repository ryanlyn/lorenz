import { settingsForIssueState } from "@lorenz/config";
import { issueIsActive } from "@lorenz/dispatch";
import type { AgentMcpEndpointLease } from "@lorenz/mcp";
import { ensembleSize } from "@lorenz/issue";
import {
  errorMessage,
  type AgentExecutor,
  type AgentSession,
  type AgentUpdate,
  type HookExecutionMessage,
  type Issue,
  type Settings,
  type TrackerIssueEvent,
  type TrackerIssueEventPage,
  type TrackerIssueEventQuery,
  type WorkflowDefinition,
} from "@lorenz/domain";

import { AcceptanceGate, type WorkspaceCommand } from "./acceptance.js";
import { buildPrompt, continuationPrompt } from "./prompt.js";
import {
  hookStageTimeoutMs,
  runSetupStage,
  steeringFeedTimeoutMs,
  throwIfAborted,
  toError,
  workspaceCreateTimeoutMs,
} from "./stages.js";
import { SteeringController, type QueuedTurn } from "./steering.js";
import {
  isToolCallNotification,
  settleTurn,
  TurnActivityTracker,
  withSessionAbort,
  type TurnActivity,
} from "./turns.js";
import { UsageLedger } from "./usage-ledger.js";

const workspaceCreateStage = "workspace.create_for_issue";
const beforeRunHookStage = "workspace.run_before_run_hook";
const afterRunHookStage = "workspace.run_after_run_hook";

export { AcceptanceExhaustedError } from "./acceptance.js";
export { buildPrompt, continuationPrompt, issueEventsPrompt } from "./prompt.js";

interface SetupStageSignalOptions {
  abortSignal?: AbortSignal | undefined;
  hookName?: HookExecutionMessage["hookName"] | undefined;
  onHookEvent?: ((message: HookExecutionMessage) => void) | undefined;
}

export interface RunAgentAttemptAdapters {
  createWorkspaceForIssue(
    settings: Settings,
    issue: Issue,
    options: {
      slotIndex: number;
      ensembleSize: number;
      workerHost: string | null;
      forceSlotSuffix?: boolean;
      abortSignal?: AbortSignal | undefined;
      onHookEvent?: ((message: HookExecutionMessage) => void) | undefined;
    },
  ): Promise<string>;
  runHook(
    command: string,
    workspace: string,
    hooks: Settings["hooks"],
    workerHost: string | null,
    options?: SetupStageSignalOptions,
    issue?: Issue,
  ): Promise<void>;
  /** Runs acceptance checks. Required only when the workflow configures `acceptance`. */
  runWorkspaceCommand: WorkspaceCommand;
  executorFactory(settings: Settings): Promise<AgentExecutor> | AgentExecutor;
}

/**
 * Production callers compose a complete `RunAgentAttemptAdapters` object at the
 * runtime boundary, then pass per-run overrides through `adapters`. Keeping the
 * core input partial is intentional: tests can override only the adapter under
 * inspection, while missing production defaults still fail at the exact adapter
 * lookup that cannot continue.
 */
type RunAgentAttemptAdapterOverrides = Partial<RunAgentAttemptAdapters>;

/**
 * The executor `startSession` input EXTENDED with the optional per-run
 * `mcpEndpoint` lease. The base is the shared `AgentExecutor.startSession`
 * parameter (so every required field stays in lockstep with the interface); the
 * extra optional `mcpEndpoint` is carried through to the acp executor's widened
 * input. Building the call argument as this type keeps the value assignable to
 * the narrower interface param without an excess-property error on a fresh
 * literal.
 */
type StartSessionInput = Parameters<AgentExecutor["startSession"]>[0] & {
  mcpEndpoint?: AgentMcpEndpointLease | null;
};

export interface RunResult {
  workspace: string;
  turnCount: number;
  agentKind: string;
  finalIssue?: Issue | undefined;
}

export interface RunAgentAttemptInput {
  issue: Issue;
  workflow: WorkflowDefinition;
  settings?: Settings;
  workerHost?: string | null;
  slotIndex?: number;
  attempt?: number | null;
  /**
   * The dispatch coordinator's per-run MCP endpoint lease for THIS run, threaded
   * straight into `executor.startSession`. When present (non-null) the acp executor
   * USES it and skips acquiring/releasing its own endpoint (the coordinator owns
   * the whole lease). Absent / null on the local / non-pool path, where acp
   * acquires AND releases its own endpoint byte-for-byte.
   */
  mcpEndpoint?: AgentMcpEndpointLease | null;
  /**
   * Gated co-residence override for the workspace layout. When `true` the slot
   * suffix is applied UNCONDITIONALLY (so two solo runs of one issue co-residing on
   * one machine get distinct `<issue>/<slotIndex>` dirs instead of sharing the bare
   * path); the coordinator/runtime sets it only when `slotsPerMachine > 1`
   * co-residence is active. Absent / `false` (the default) keeps the single-slot
   * bare layout byte-identical.
   */
  forceSlotSuffix?: boolean;
  onUpdate?: (update: AgentUpdate) => void;
  fetchIssue?: (issue: Issue) => Promise<Issue>;
  /** Subscribe to live human-authored events for this run's issue. */
  subscribeIssueEvents?: (listener: (events: TrackerIssueEvent[]) => void) => () => void;
  /** Recover issue events missed by the live subscription. */
  fetchIssueEvents?: (
    sinceTs: string,
    query: TrackerIssueEventQuery,
  ) => Promise<TrackerIssueEventPage>;
  /** Move the issue on Lorenz's behalf. Required when the workflow configures `acceptance`. */
  transitionIssue?: ((issue: Issue, state: string) => Promise<void>) | undefined;
  /** Post an acceptance receipt on the issue. */
  commentIssue?: ((issue: Issue, body: string) => Promise<void>) | undefined;
  abortSignal?: AbortSignal | undefined;
  adapters?: RunAgentAttemptAdapterOverrides | undefined;
}

export async function runAgentAttempt(input: RunAgentAttemptInput): Promise<RunResult> {
  return new RunController(input).run();
}

/** Everything a run needs once its workspace exists. */
interface RunContext {
  workspace: string;
  workerHost: string | null;
  slotIndex: number;
  size: number;
  steering: SteeringController;
  activities: TurnActivityTracker;
  usage: UsageLedger;
}

class RunController {
  private issue: Issue;
  private readonly settings: Settings;
  /** Settings for the issue's current state; refreshed between turns. */
  private runtime: Settings;
  private turnCount = 0;
  private gate: AcceptanceGate | null = null;

  constructor(private readonly input: RunAgentAttemptInput) {
    this.issue = input.issue;
    this.settings = input.settings ?? input.workflow.settings;
    this.runtime = settingsForIssueState(this.settings, input.issue.state);
  }

  async run(): Promise<RunResult> {
    const { input } = this;
    const size = ensembleSize(this.issue) ?? this.settings.agent.ensembleSize;
    if (this.settings.acceptance && size > 1) {
      throw new Error("acceptance_unsupported: ensemble slots cannot share one issue's acceptance");
    }
    const slotIndex = input.slotIndex ?? 0;
    const workerHost = input.workerHost ?? null;
    let workspace: string | null = null;
    const activities = new TurnActivityTracker();
    const steering = new SteeringController({
      activities,
      abortSignal: input.abortSignal,
      maxTurns: () => this.runtime.agent.maxTurns,
      feedTimeoutMs: () => steeringFeedTimeoutMs(this.runtime),
      warn: (message) => input.onUpdate?.({ type: "stderr", workspacePath: workspace, message }),
      subscribe: input.subscribeIssueEvents,
      fetchIssueEvents: input.fetchIssueEvents,
    });

    try {
      workspace = await this.prepareWorkspace(slotIndex, size, workerHost);
    } catch (error) {
      steering.close();
      throw error;
    }

    let failure: { error: unknown } | undefined;
    try {
      await this.runBeforeRunHook(workspace, workerHost);
      const usage = new UsageLedger();
      this.gate = this.acceptanceGate(workspace, workerHost, usage);
      const context: RunContext = {
        workspace,
        workerHost,
        slotIndex,
        size,
        steering,
        activities,
        usage,
      };
      await this.work(context);
    } catch (error) {
      failure = { error };
    } finally {
      steering.close();
      await this.runAfterRunHook(this.runtime, workspace, workerHost, this.issue);
    }
    if (failure) throw toError(failure.error);

    return {
      workspace,
      turnCount: this.turnCount,
      agentKind: this.runtime.agent.kind,
      finalIssue: this.issue,
    };
  }

  /** Verify first when the issue is already awaiting acceptance, otherwise put an agent to work. */
  private async work(context: RunContext): Promise<void> {
    const { gate } = this;
    let repair: string | null = null;
    if (gate?.isRequestedFor(this.issue)) {
      const outcome = await gate.verify(this.issue);
      this.issue = outcome.issue;
      if (outcome.kind !== "rejected") return;
      this.runtime = settingsForIssueState(this.settings, this.issue.state);
      repair = outcome.repairPrompt;
    }
    await this.runSession(context, repair);
  }

  private async runSession(context: RunContext, repair: string | null): Promise<void> {
    const { input } = this;
    const { steering, activities, usage } = context;
    const executor = await executorFor(input.adapters, this.runtime);
    const startSessionInput: StartSessionInput = {
      workspace: context.workspace,
      workerHost: context.workerHost,
      issue: this.issue,
      settings: this.runtime,
      // The dispatch coordinator's per-run endpoint, or null when the executor must own one.
      mcpEndpoint: input.mcpEndpoint ?? null,
      // Updates are forwarded without being retained: a session streams for hours, and the full
      // history already reaches the log and trace through onUpdate.
      onUpdate: (update) => {
        activities.observe(update);
        input.onUpdate?.(usage.merge("implementer", update));
      },
    };
    const session = await executor.startSession(startSessionInput);
    let stopping: Promise<void> | undefined;
    const stopSession = async (): Promise<void> => (stopping ??= session.stop());
    const stopOnAbort = (): void => {
      stopSession().catch((error: unknown) => {
        process.stderr.write(`session.stop failed: ${String(error)}\n`);
      });
    };
    input.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
    let turnError: { error: unknown } | undefined;
    try {
      throwIfAborted(input.abortSignal);
      steering.attach(session, this.issue);
      await this.runTurns(context, executor, session, stopSession, repair);
    } catch (error) {
      turnError = { error };
    }
    steering.stopDelivery();
    input.abortSignal?.removeEventListener("abort", stopOnAbort);
    try {
      await stopSession();
    } catch (error) {
      // What went wrong in the turn explains more than the cleanup that followed it.
      turnError ??= { error };
    }
    if (turnError) throw turnError.error;
  }

  /**
   * Alternate autonomous turns, queued human messages and acceptance rounds until the issue
   * leaves the active states, the agent goes idle, or the turn budget runs out.
   */
  private async runTurns(
    context: RunContext,
    executor: AgentExecutor,
    session: AgentSession,
    stopSession: () => Promise<void>,
    initialRepair: string | null,
  ): Promise<void> {
    const { input, gate } = this;
    const { steering, activities } = context;
    let autonomousTurnCount = 0;
    // A repair turn may exceed max_turns: acceptance rounds are bounded by their own limit.
    let repair = initialRepair;
    const autonomousBudgetSpent = (): boolean =>
      autonomousTurnCount >= this.runtime.agent.maxTurns && repair === null;

    while (!autonomousBudgetSpent() || steering.pendingTurn) {
      throwIfAborted(input.abortSignal);
      await steering.settled();
      if (steering.pendingTurn && !steering.pendingTurn.activated) {
        if (!(await this.activatePendingTurn(steering))) break;
      }
      const queuedTurn = steering.takeTurn();
      if (!queuedTurn && autonomousBudgetSpent()) break;

      let turnUpdates: AgentUpdate[];
      let activity: TurnActivity;
      if (queuedTurn) {
        activity = queuedTurn.activity;
        turnUpdates = await this.finishQueuedTurn(steering, queuedTurn, stopSession);
      } else {
        const prompt = await this.nextPrompt(context, autonomousTurnCount, repair);
        repair = null;
        activity = activities.register({ direct: true });
        try {
          const turn = settleTurn(
            withSessionAbort(
              async () => executor.runTurn(session, prompt, this.issue),
              stopSession,
              input.abortSignal,
            ),
          ).then((outcome) => {
            if ("error" in outcome) steering.stopDelivery();
            return outcome;
          });
          autonomousTurnCount += 1;
          // Steering opens once the first turn is in flight, so messages queue behind it.
          if (autonomousTurnCount === 1) {
            const opened = steering.open();
            await Promise.race([turn, opened]);
            await opened;
          }
          const outcome = await turn;
          if ("error" in outcome) throw outcome.error;
          turnUpdates = outcome.updates;
        } finally {
          activities.release(activity);
        }
      }
      this.turnCount += 1;

      // An autonomous ACP turn without a tool call means the agent has nothing left to do. The
      // streamed activity is authoritative because a long turn's returned batch may be bounded.
      const wentIdle =
        !queuedTurn &&
        this.turnCount > 1 &&
        this.runtime.agents[this.runtime.agent.kind]?.executor === "acp" &&
        !activity.sawToolCall &&
        !turnUpdates.some(isToolCallNotification);

      if (wentIdle && !steering.recoveryAvailable) {
        await steering.settled();
        if (!steering.pendingTurn) break;
      }
      if (!input.fetchIssue) {
        if (steering.pendingTurn) {
          steering.reportFailure("issue refresh", new Error("issue refresh is unavailable"));
        }
        break;
      }
      const pendingBeforeRefresh = steering.pendingTurn;
      try {
        this.issue = await input.fetchIssue(this.issue);
      } catch (error) {
        throwIfAborted(input.abortSignal);
        await steering.settled();
        if (steering.pendingTurn) {
          steering.reportFailure("issue refresh", error);
          break;
        }
        if (queuedTurn) break;
        throw error;
      }
      await steering.settled();
      if (!this.adoptIssueState()) break;
      if (pendingBeforeRefresh && steering.pendingTurn === pendingBeforeRefresh) {
        if (steering.exhausted) break;
        pendingBeforeRefresh.activate();
        continue;
      }
      if (steering.pendingTurn) continue;
      await steering.flush(wentIdle || autonomousTurnCount >= this.runtime.agent.maxTurns);
      if (steering.pendingTurn) continue;

      // Evidence the agent has not seen yet comes before verifying again.
      if (repair !== null) continue;
      if (gate?.isRequestedFor(this.issue)) {
        const outcome = await gate.verify(this.issue);
        this.issue = outcome.issue;
        if (outcome.kind !== "rejected") break;
        repair = outcome.repairPrompt;
        continue;
      }
      if (wentIdle) break;
    }
  }

  private async nextPrompt(
    context: RunContext,
    autonomousTurnCount: number,
    repair: string | null,
  ): Promise<string> {
    if (autonomousTurnCount > 0) {
      return repair ?? continuationPrompt(autonomousTurnCount + 1, this.runtime.agent.maxTurns);
    }
    const { input } = this;
    const prompt = await buildPrompt(
      input.workflow.parsedPromptTemplate ?? input.workflow.promptTemplate,
      this.issue,
      {
        attempt: input.attempt ?? null,
        slotIndex: context.slotIndex,
        ensembleSize: context.size,
      },
    );
    return repair === null ? prompt : `${prompt}\n\n${repair}`;
  }

  /**
   * Take on the refreshed issue's settings. Returns false when this session should end because the
   * issue is no longer active or its state calls for a different agent.
   */
  private adoptIssueState(): boolean {
    if (!issueIsActive(this.issue, this.settings)) return false;
    // The handoff state belongs to the gate; the session stays warm for a possible repair.
    if (this.gate?.isRequestedFor(this.issue)) return true;
    const refreshed = settingsForIssueState(this.settings, this.issue.state);
    if (
      refreshed.agent.kind !== this.runtime.agent.kind ||
      backendProfile(refreshed) !== backendProfile(this.runtime)
    ) {
      return false;
    }
    this.runtime = refreshed;
    return true;
  }

  /** Release the next queued message to the agent, unless the issue has moved on without it. */
  private async activatePendingTurn(steering: SteeringController): Promise<boolean> {
    const { input } = this;
    if (!input.fetchIssue) {
      steering.reportFailure("issue refresh", new Error("issue refresh is unavailable"));
      return false;
    }
    try {
      this.issue = await input.fetchIssue(this.issue);
    } catch (error) {
      throwIfAborted(input.abortSignal);
      await steering.settled();
      steering.reportFailure("issue refresh", error);
      return false;
    }
    await steering.settled();
    if (!this.adoptIssueState()) return false;
    if (steering.exhausted) return false;
    steering.pendingTurn?.activate();
    return true;
  }

  private async finishQueuedTurn(
    steering: SteeringController,
    turn: QueuedTurn,
    stopSession: () => Promise<void>,
  ): Promise<AgentUpdate[]> {
    let completed = false;
    try {
      const outcome = await withSessionAbort(
        async () => turn.outcome,
        stopSession,
        this.input.abortSignal,
      );
      if ("error" in outcome) throw outcome.error;
      completed = true;
      return outcome.updates;
    } finally {
      steering.finishTurn(turn, completed);
    }
  }

  private acceptanceGate(
    workspace: string,
    workerHost: string | null,
    usage: UsageLedger,
  ): AcceptanceGate | null {
    const { input } = this;
    const { acceptance } = this.settings;
    if (!acceptance) return null;
    const { fetchIssue, transitionIssue } = input;
    const runCommand = input.adapters?.runWorkspaceCommand;
    if (!fetchIssue || !transitionIssue) {
      throw new Error("acceptance_unsupported: the tracker cannot move issues on Lorenz's behalf");
    }
    if (!runCommand) throw new Error("agent_runner_adapter_missing: runWorkspaceCommand");
    return new AcceptanceGate({
      acceptance,
      settings: this.runtime,
      workspace,
      workerHost,
      abortSignal: input.abortSignal,
      usage,
      onUpdate: (update) => input.onUpdate?.(update),
      runCommand,
      executorFactory: async (settings) => executorFor(input.adapters, settings),
      fetchIssue,
      transitionIssue,
      commentIssue: input.commentIssue,
    });
  }

  private async prepareWorkspace(
    slotIndex: number,
    size: number,
    workerHost: string | null,
  ): Promise<string> {
    const { input, runtime } = this;
    const workspace = await runSetupStage(
      workspaceCreateStage,
      workspaceCreateTimeoutMs(runtime),
      async ({ abortSignal }) =>
        createWorkspaceForIssue(input.adapters, runtime, this.issue, {
          slotIndex,
          ensembleSize: size,
          workerHost,
          // Two solo runs of one issue can share a machine; the suffix keeps their dirs apart.
          forceSlotSuffix: input.forceSlotSuffix ?? false,
          abortSignal,
          onHookEvent: (message) => this.emitHookUpdate(message),
        }),
      input.abortSignal,
    );
    input.onUpdate?.({
      type: "workspace_prepared",
      workspacePath: workspace,
      message: `workspace prepared at ${workspace}`,
    });
    return workspace;
  }

  private async runBeforeRunHook(workspace: string, workerHost: string | null): Promise<void> {
    const { input, runtime } = this;
    const beforeRun = runtime.hooks.beforeRun;
    if (!beforeRun) return;
    await runSetupStage(
      beforeRunHookStage,
      hookStageTimeoutMs(runtime),
      async ({ abortSignal }) =>
        runHook(
          input.adapters,
          beforeRun,
          workspace,
          runtime.hooks,
          workerHost,
          {
            abortSignal,
            hookName: "before_run",
            onHookEvent: (message) => this.emitHookUpdate(message),
          },
          this.issue,
        ),
      input.abortSignal,
    );
  }

  private async runAfterRunHook(
    runtime: Settings,
    workspace: string,
    workerHost: string | null,
    issue: Issue,
  ): Promise<void> {
    const input = this.input;
    const afterRun = runtime.hooks.afterRun;
    if (!afterRun) return;
    try {
      await runSetupStage(afterRunHookStage, hookStageTimeoutMs(runtime), async ({ abortSignal }) =>
        runHook(
          input.adapters,
          afterRun,
          workspace,
          runtime.hooks,
          workerHost,
          {
            abortSignal,
            hookName: "after_run",
            onHookEvent: (message) => this.emitHookUpdate(message),
          },
          issue,
        ),
      );
    } catch (error) {
      input.onUpdate?.({
        type: "stderr",
        workspacePath: workspace,
        message: `Ignoring after_run hook failure (${afterRunHookStage}): ${errorMessage(error)}`,
      });
    }
  }

  private emitHookUpdate(message: HookExecutionMessage): void {
    this.input.onUpdate?.({
      type: "hook_execution",
      message,
      workspacePath: message.cwd,
      timestamp: new Date(),
    });
  }
}

async function executorFor(
  adapters: RunAgentAttemptAdapterOverrides | undefined,
  settings: Settings,
): Promise<AgentExecutor> {
  if (adapters?.executorFactory) return adapters.executorFactory(settings);
  throw new Error("agent_runner_adapter_missing: executorFactory");
}

function backendProfile(settings: Settings): string {
  return JSON.stringify(settings.agents[settings.agent.kind] ?? null);
}

async function createWorkspaceForIssue(
  adapters: RunAgentAttemptAdapterOverrides | undefined,
  settings: Settings,
  issue: Issue,
  options: {
    slotIndex: number;
    ensembleSize: number;
    workerHost: string | null;
    forceSlotSuffix?: boolean;
    abortSignal?: AbortSignal | undefined;
    onHookEvent?: ((message: HookExecutionMessage) => void) | undefined;
  },
): Promise<string> {
  if (adapters?.createWorkspaceForIssue)
    return adapters.createWorkspaceForIssue(settings, issue, options);
  throw new Error("agent_runner_adapter_missing: createWorkspaceForIssue");
}

async function runHook(
  adapters: RunAgentAttemptAdapterOverrides | undefined,
  command: string,
  workspacePath: string,
  hooks: Settings["hooks"],
  workerHost: string | null,
  options?: SetupStageSignalOptions,
  issue?: Issue,
): Promise<void> {
  if (adapters?.runHook)
    return adapters.runHook(command, workspacePath, hooks, workerHost, options, issue);
  throw new Error("agent_runner_adapter_missing: runHook");
}
