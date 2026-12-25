import type { AgentUpdate } from "@lorenz/domain";

import { throwIfAborted } from "./stages.js";

export type TurnOutcome = { updates: AgentUpdate[] } | { error: unknown };

export interface TurnActivity {
  sawToolCall: boolean;
}

/** Capture a turn's settlement as a value so it can be raced without unhandled rejections. */
export async function settleTurn(turn: Promise<AgentUpdate[]>): Promise<TurnOutcome> {
  try {
    return { updates: await turn };
  } catch (error) {
    return { error };
  }
}

/** Resolve with `work`, or stop the session and reject as soon as the run is aborted. */
export async function withSessionAbort<T>(
  start: () => Promise<T>,
  stopSession: () => Promise<void>,
  abortSignal: AbortSignal | undefined,
): Promise<T> {
  if (!abortSignal) return start();
  throwIfAborted(abortSignal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new Error("agent_run_aborted"));
      stopSession().catch((error: unknown) => {
        process.stderr.write(`session.stop failed: ${String(error)}\n`);
      });
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([start(), aborted]);
  } finally {
    if (onAbort) abortSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * Attributes streamed tool calls to turns.
 *
 * Turns are registered in the order the session will start them and matched to `turn_started`
 * notifications. Only one bit per turn is kept: a session can stream for hours, and retaining its
 * updates would leak memory for as long.
 */
export class TurnActivityTracker {
  private readonly pending: TurnActivity[] = [];
  private active: TurnActivity | undefined;
  /** The unqueued turn in flight, for executors that never announce `turn_started`. */
  private direct: TurnActivity | undefined;

  register(options: { direct?: boolean } = {}): TurnActivity {
    const activity: TurnActivity = { sawToolCall: false };
    this.pending.push(activity);
    if (options.direct) this.direct = activity;
    return activity;
  }

  release(activity: TurnActivity): void {
    const index = this.pending.indexOf(activity);
    if (index !== -1) this.pending.splice(index, 1);
    if (this.active === activity) this.active = undefined;
    if (this.direct === activity) this.direct = undefined;
  }

  observe(update: AgentUpdate): void {
    if (update.type === "turn_started") this.active = this.pending.shift();
    if (!isToolCallNotification(update)) return;
    const activity = this.active ?? this.direct;
    if (activity) activity.sawToolCall = true;
  }
}

/** True for a streamed ACP session notification describing a tool call. */
export function isToolCallNotification(update: AgentUpdate): boolean {
  return (
    update.type === "session_notification" && update.message.update?.sessionUpdate === "tool_call"
  );
}
