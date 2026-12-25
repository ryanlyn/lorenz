import {
  boundTrackerIssueEventText,
  errorMessage,
  trackerIssueEventsBytes,
  type AgentSession,
  type Issue,
  type TrackerIssueEvent,
  type TrackerIssueEventPage,
  type TrackerIssueEventQuery,
} from "@lorenz/domain";

import { issueEventsPrompt } from "./prompt.js";
import { runSetupStage, throwIfAborted } from "./stages.js";
import {
  compareSteeringTs,
  freshSteeringEvents,
  maxSteeringTs,
  positiveDecimalOrderingKey,
  steeringEventChunk,
  validateIssueEventPage,
} from "./steering-events.js";
import {
  settleTurn,
  type TurnActivity,
  type TurnActivityTracker,
  type TurnOutcome,
} from "./turns.js";

const issueEventsFeedStage = "tracker.fetch_issue_events";
const maxBufferedIssueEventBytes = 64 * 1024;
const maxQueuedIssueEventBytes = 4 * maxBufferedIssueEventBytes;
const maxRecoveredIssueEvents = 1_000;

export interface QueuedTurn {
  outcome: Promise<TurnOutcome>;
  activity: TurnActivity;
  promptBytes: number;
  activated: boolean;
  activate(): void;
}

export interface SteeringOptions {
  activities: TurnActivityTracker;
  abortSignal: AbortSignal | undefined;
  /** Per-run ceiling on steering turns; read live because a state override can change it. */
  maxTurns: () => number;
  feedTimeoutMs: () => number;
  /** Report a non-fatal steering problem. */
  warn: (message: string) => void;
  subscribe?: ((listener: (events: TrackerIssueEvent[]) => void) => () => void) | undefined;
  fetchIssueEvents?:
    | ((sinceTs: string, query: TrackerIssueEventQuery) => Promise<TrackerIssueEventPage>)
    | undefined;
}

interface QueueResult {
  acceptedThrough: string | null;
  backpressured: boolean;
  failed: boolean;
}

/**
 * Delivers human messages posted on the issue into the running agent session.
 *
 * Messages arrive over a live subscription and through cursor-based recovery reads, so a push
 * missed during setup or a reconnect is still delivered, exactly once and in order. Each delivery
 * becomes a queued turn the run loop activates between its own turns.
 *
 * Lifecycle: subscribed and buffering from construction, {@link attach}ed once a session exists,
 * {@link open}ed when the first turn is in flight, {@link stopDelivery} on failure, {@link close}d
 * at the end of the run.
 */
export class SteeringController {
  private buffered: TrackerIssueEvent[] = [];
  private bufferedBytes = 0;
  private bufferOverflowed = false;

  private session: AgentSession | null = null;
  private attached = false;
  private ready = false;
  private stopped = false;

  private readonly queue: QueuedTurn[] = [];
  private queuedBytes = 0;
  private queuedTurnCount = 0;
  private completedTurnCount = 0;

  private readonly seenTs = new Set<string>();
  private snapshotCursorTs: string | null | undefined;
  private recoveryCursorTs = "0";
  private canRecover = false;
  private readonly recoveryController = new AbortController();
  private readonly recoverySignal: AbortSignal;

  private flushTail: Promise<void> = Promise.resolve();
  private optionalFlushQueued = false;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: SteeringOptions) {
    this.recoverySignal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, this.recoveryController.signal])
      : this.recoveryController.signal;
    this.unsubscribe = options.subscribe?.((events) => this.receive(events));
  }

  /** True when missed messages can be re-read, so an idle turn must not end the run unchecked. */
  get recoveryAvailable(): boolean {
    return this.canRecover;
  }

  get pendingTurn(): QueuedTurn | undefined {
    return this.queue[0];
  }

  /** True once this run has delivered as many steering turns as it may. */
  get exhausted(): boolean {
    return this.completedTurnCount >= this.options.maxTurns();
  }

  attach(session: AgentSession, issue: Issue): void {
    this.session = session;
    if (!session.queueTurn) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.buffered = [];
      this.bufferedBytes = 0;
    }
    this.canRecover =
      typeof session.queueTurn === "function" && Boolean(this.options.fetchIssueEvents);
    if (this.canRecover && typeof issue.issueEventCursor !== "string") {
      throw new Error(
        'tracker issue event cursor is required when recovery is configured; use "0" for an empty boundary',
      );
    }
    const cursor = issue.issueEventCursor;
    if (
      cursor !== null &&
      cursor !== undefined &&
      cursor !== "0" &&
      !positiveDecimalOrderingKey(cursor)
    ) {
      throw new Error(`invalid tracker issue event ordering key: ${cursor}`);
    }
    this.snapshotCursorTs = cursor;
    this.recoveryCursorTs = cursor ?? "0";
    this.attached = true;
  }

  /** Start delivering. Resolves once messages missed during setup have been queued. */
  async open(): Promise<void> {
    this.ready = true;
    this.reportBufferOverflow();
    await this.flush(false);
  }

  /** Recover missed messages after every flush already scheduled. */
  async flush(required: boolean): Promise<void> {
    const scheduled = this.flushTail.then(async () => this.recover(required));
    this.flushTail = scheduled.catch(() => {});
    return scheduled;
  }

  /** Wait for flushes scheduled so far. */
  async settled(): Promise<void> {
    await this.flushTail;
  }

  /** Remove the next queued turn; pair with {@link finishTurn}. */
  takeTurn(): QueuedTurn | undefined {
    return this.queue.shift();
  }

  finishTurn(turn: QueuedTurn, completed: boolean): void {
    if (completed) this.completedTurnCount += 1;
    this.queuedBytes = Math.max(0, this.queuedBytes - turn.promptBytes);
    this.options.activities.release(turn.activity);
  }

  reportFailure(stage: string, error: unknown): void {
    this.options.warn(`Ignoring steering ${stage} failure: ${errorMessage(error)}`);
  }

  /** Stop queueing and cancel recovery reads; already queued turns are left to the caller. */
  stopDelivery(): void {
    this.stopped = true;
    this.recoveryController.abort();
  }

  close(): void {
    this.stopDelivery();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private receive(events: TrackerIssueEvent[]): void {
    this.buffer(events);
    if (!this.attached) return;
    this.reportBufferOverflow();
    if (this.ready) this.scheduleOptionalFlush();
  }

  private buffer(events: TrackerIssueEvent[]): void {
    for (const event of events) {
      if (event.authorizedForSteering !== true) continue;
      const bounded = boundTrackerIssueEventText(event, maxBufferedIssueEventBytes);
      if (!bounded) {
        this.bufferOverflowed = true;
        continue;
      }
      const eventBytes = trackerIssueEventsBytes([bounded]);
      if (this.bufferedBytes + eventBytes > maxBufferedIssueEventBytes) {
        this.bufferOverflowed = true;
        continue;
      }
      this.buffered.push(bounded);
      this.bufferedBytes += eventBytes;
    }
  }

  private reportBufferOverflow(): void {
    if (!this.bufferOverflowed) return;
    this.bufferOverflowed = false;
    this.reportFailure(
      "buffer",
      new Error("pending issue messages exceeded the live-delivery buffer"),
    );
  }

  private scheduleOptionalFlush(): void {
    if (this.optionalFlushQueued) return;
    this.optionalFlushQueued = true;
    const scheduled = this.flushTail.then(async () => {
      this.optionalFlushQueued = false;
      await this.recover(false);
    });
    this.flushTail = scheduled.catch(() => {});
  }

  private async recover(required: boolean): Promise<void> {
    try {
      const page = await this.fetchPage(this.recoveryCursorTs);
      const queued = this.enqueue(page.events, !page.hasMore);
      if (
        queued.acceptedThrough !== null &&
        compareSteeringTs(queued.acceptedThrough, this.recoveryCursorTs) > 0
      ) {
        this.recoveryCursorTs = queued.acceptedThrough;
      }
      if (
        page.hasMore &&
        queued.acceptedThrough === null &&
        !queued.backpressured &&
        this.queuedTurnCount < this.options.maxTurns()
      ) {
        throw new Error("steering recovery page made no progress");
      }
      if (queued.failed) throw new Error("steering_event_queue_failed");
    } catch (error) {
      if (this.recoveryController.signal.aborted && !this.options.abortSignal?.aborted) return;
      throwIfAborted(this.options.abortSignal);
      if (required) throw error;
      this.reportFailure("recovery", error);
    }
  }

  private async fetchPage(sinceTs: string): Promise<TrackerIssueEventPage> {
    const fetchIssueEvents = this.options.fetchIssueEvents;
    if (!fetchIssueEvents || !this.canRecover) return { events: [], hasMore: false };
    const page = await runSetupStage(
      issueEventsFeedStage,
      this.options.feedTimeoutMs(),
      async ({ abortSignal }) =>
        fetchIssueEvents(sinceTs, {
          maxEvents: maxRecoveredIssueEvents,
          maxBytes: maxBufferedIssueEventBytes,
          abortSignal,
        }),
      this.recoverySignal,
    );
    validateIssueEventPage(page, maxRecoveredIssueEvents, maxBufferedIssueEventBytes);
    return page;
  }

  private enqueue(events: TrackerIssueEvent[], includeBuffered: boolean): QueueResult {
    const session = this.session;
    const queueTurn = session?.queueTurn?.bind(session);
    if (this.stopped || !queueTurn) {
      return { acceptedThrough: null, backpressured: false, failed: false };
    }
    const candidates = includeBuffered ? [...this.buffered, ...events] : events;
    if (includeBuffered) {
      this.buffered = [];
      this.bufferedBytes = 0;
    }
    const { fresh, invalidTs } = freshSteeringEvents(
      candidates,
      this.seenTs,
      this.snapshotCursorTs,
    );
    if (invalidTs.length > 0) {
      this.reportFailure(
        "event validation",
        new Error(`invalid ordering keys: ${invalidTs.join(", ")}`),
      );
    }

    let acceptedThrough: string | null = null;
    let offset = 0;
    while (offset < fresh.length && this.queuedTurnCount < this.options.maxTurns()) {
      const chunk = steeringEventChunk(fresh, offset, maxBufferedIssueEventBytes);
      const prompt = issueEventsPrompt(chunk.promptEvents);
      const promptBytes = Buffer.byteLength(prompt);
      if (this.queuedBytes + promptBytes > maxQueuedIssueEventBytes) {
        this.buffer(fresh.slice(offset));
        this.reportBufferOverflow();
        return { acceptedThrough, backpressured: true, failed: false };
      }
      const activity = this.options.activities.register();
      let release: (() => void) | undefined;
      const startWhen = new Promise<void>((resolve) => {
        release = resolve;
      });
      let outcome: Promise<TurnOutcome>;
      try {
        outcome = settleTurn(queueTurn(prompt, { startWhen })).then((settled) => {
          if ("error" in settled) this.stopDelivery();
          return settled;
        });
      } catch (error) {
        this.options.activities.release(activity);
        this.buffer(fresh.slice(offset));
        this.reportBufferOverflow();
        this.reportFailure("queue", error);
        return { acceptedThrough, backpressured: false, failed: true };
      }
      const turn: QueuedTurn = {
        outcome,
        activity,
        promptBytes,
        activated: false,
        activate() {
          if (turn.activated) return;
          turn.activated = true;
          release?.();
        },
      };
      this.queue.push(turn);
      this.queuedBytes += promptBytes;
      this.queuedTurnCount += 1;
      for (const event of chunk.sourceEvents) this.seenTs.add(event.ts);
      acceptedThrough = maxSteeringTs(chunk.sourceEvents, acceptedThrough ?? "0");
      offset += chunk.sourceEvents.length;
    }
    return { acceptedThrough, backpressured: false, failed: false };
  }
}
