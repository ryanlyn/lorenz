import type { AgentUpdate, UsageTokenUpdate } from "@lorenz/domain";

interface Tokens {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

const zero = (): Tokens => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });

/**
 * Presents several agent sessions as one cumulative usage stream.
 *
 * Executors report usage as per-session high-water marks and the orchestrator keeps one
 * high-water mark per run. A reviewer session's lower totals would therefore be swallowed, so
 * each session's own mark is tracked here and every report carries their sum.
 */
export class UsageLedger {
  private readonly sessions = new Map<string, Tokens>();

  /** Rewrite a session's cumulative usage as the run's; other updates pass through unchanged. */
  merge(session: string, update: AgentUpdate): AgentUpdate {
    if (!update.usage || update.usageKind === "delta") return update;
    return { ...update, usage: this.record(session, update.usage), usageKind: "cumulative" };
  }

  private record(session: string, usage: UsageTokenUpdate): UsageTokenUpdate {
    const mark = this.sessions.get(session) ?? zero();
    mark.inputTokens = Math.max(mark.inputTokens, usage.inputTokens ?? 0);
    mark.outputTokens = Math.max(mark.outputTokens, usage.outputTokens ?? 0);
    mark.totalTokens = Math.max(
      mark.totalTokens,
      usage.totalTokens ?? 0,
      mark.inputTokens + mark.outputTokens,
    );
    this.sessions.set(session, mark);
    if (this.sessions.size === 1) return usage;

    const sum = zero();
    for (const tokens of this.sessions.values()) {
      sum.inputTokens += tokens.inputTokens;
      sum.outputTokens += tokens.outputTokens;
      sum.totalTokens += tokens.totalTokens;
    }
    return sum;
  }
}
