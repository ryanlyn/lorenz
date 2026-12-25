import {
  acceptanceSummary,
  errorMessage,
  type AcceptanceCheckResult,
  type AcceptancePhase,
  type AcceptanceReport,
  type AcceptanceReviewResult,
  type AcceptanceReviewSettings,
  type AcceptanceSettings,
  type AgentExecutor,
  type AgentUpdate,
  type Issue,
  type Settings,
} from "@lorenz/domain";

import {
  parseVerdict,
  receiptComment,
  repairPrompt,
  reviewPrompt,
  verdictReminderPrompt,
} from "./acceptance-prompts.js";
import { throwIfAborted } from "./stages.js";
import { withSessionAbort } from "./turns.js";
import type { UsageLedger } from "./usage-ledger.js";

const maxCheckOutputChars = 6_000;
const maxReviewTextChars = 64 * 1024;
const revisionTimeoutMs = 120_000;
const maxProgressIntervalMs = 30_000;

/**
 * One line identifying the workspace: HEAD, then the tree of everything not ignored, committed or
 * not. The tree is built in a scratch index so the agent's own staging area is untouched.
 *
 * Prints nothing unless the workspace itself is a repository root, so a workspace that happens to
 * sit inside some other checkout is not credited with that checkout's revision. The prefix keeps
 * login-shell noise from being mistaken for the answer.
 */
const revisionCommand = `
[ -z "$(git rev-parse --show-cdup 2>/dev/null)" ] || exit 0
head=$(git rev-parse --verify --quiet HEAD) || exit 0
scratch=$(mktemp -d) || exit 1
trap 'rm -rf "$scratch"' EXIT
cp "$(git rev-parse --git-path index)" "$scratch/index" 2>/dev/null
export GIT_INDEX_FILE="$scratch/index"
git add --all 2>/dev/null
echo "lorenz-revision $head $(git write-tree) $(git rev-parse 'HEAD^{tree}')"
`;

/** Files changed or removed between two trees. Files a reviewer adds, such as caches, are fine. */
const alteredFilesCommand = (before: string, after: string): string =>
  `set -o pipefail; git diff-tree -r --name-only --diff-filter=a ${before} ${after} | sed 's/^/lorenz-altered /'`;

interface Revision {
  head: string;
  tree: string;
  dirty: boolean;
}

export interface WorkspaceCommand {
  (
    command: string,
    cwd: string,
    options: {
      timeoutMs: number;
      workerHost: string | null;
      abortSignal?: AbortSignal | undefined;
      issue?: Issue | undefined;
    },
  ): Promise<{ exitCode: number | null; output: string }>;
}

export interface AcceptanceGateOptions {
  acceptance: AcceptanceSettings;
  settings: Settings;
  workspace: string;
  workerHost: string | null;
  abortSignal: AbortSignal | undefined;
  usage: UsageLedger;
  onUpdate: (update: AgentUpdate) => void;
  runCommand: WorkspaceCommand;
  executorFactory: (settings: Settings) => Promise<AgentExecutor> | AgentExecutor;
  fetchIssue: (issue: Issue) => Promise<Issue>;
  transitionIssue: (issue: Issue, state: string) => Promise<void>;
  commentIssue: ((issue: Issue, body: string) => Promise<void>) | undefined;
}

export type AcceptanceOutcome =
  | { kind: "accepted"; issue: Issue }
  | { kind: "rejected"; issue: Issue; repairPrompt: string }
  /** Someone moved the issue while it was being verified; their decision stands. */
  | { kind: "superseded"; issue: Issue };

/** Verification failed for the last allowed time. Retrying unattended would not add information. */
export class AcceptanceExhaustedError extends Error {
  constructor(readonly report: AcceptanceReport) {
    super(`acceptance_exhausted: ${acceptanceSummary(report)}`);
    this.name = "AcceptanceExhaustedError";
  }
}

/**
 * Decides whether work an agent calls finished is finished.
 *
 * The agent requests verification by moving its issue to the handoff state. The gate gathers
 * evidence the agent did not author (configured checks, then a review by a fresh session) and
 * performs the closing transition itself. It fails closed: evidence that could not be gathered
 * rejects the promise, leaving the issue in the handoff state for a bounded retry.
 */
export class AcceptanceGate {
  private round = 0;
  private reviewSessions = 0;

  constructor(private readonly options: AcceptanceGateOptions) {}

  isRequestedFor(issue: Issue): boolean {
    return sameState(issue.state, this.options.acceptance.state);
  }

  async verify(issue: Issue): Promise<AcceptanceOutcome> {
    const { acceptance } = this.options;
    this.round += 1;
    const report: AcceptanceReport = {
      phase: "checking",
      round: this.round,
      maxRounds: acceptance.maxRounds,
      checks: [],
      review: null,
      revision: null,
      dirty: false,
    };
    this.publish(report, "checking");

    await this.withProgress(report, async () => this.runChecks(issue, report));
    const revision = await this.readRevision();
    report.revision = revision?.head ?? null;
    report.dirty = revision?.dirty ?? false;

    const checksPassed = report.checks.every((check) => check.passed);
    if (checksPassed && acceptance.review) {
      this.publish(report, "reviewing");
      report.review = await this.review(issue, report, acceptance.review, revision);
    }
    const accepted = checksPassed && report.review?.verdict !== "reject";

    throwIfAborted(this.options.abortSignal);
    const current = await this.options.fetchIssue(issue);
    if (!this.isRequestedFor(current)) return { kind: "superseded", issue: current };

    if (accepted) {
      // Publish and comment first: the transition lets reconciliation end this run at any moment.
      this.publish(report, "accepted");
      await this.comment(current, report);
      return { kind: "accepted", issue: await this.transition(current, acceptance.acceptedState) };
    }
    if (this.round >= acceptance.maxRounds) {
      this.publish(report, "exhausted");
      await this.comment(current, report);
      throw new AcceptanceExhaustedError(report);
    }
    this.publish(report, "rejected");
    return {
      kind: "rejected",
      issue: await this.transition(current, acceptance.reworkState),
      repairPrompt: repairPrompt(report, acceptance.state),
    };
  }

  /** Every check runs even after a failure, so one repair round can address all of them. */
  private async runChecks(issue: Issue, report: AcceptanceReport): Promise<void> {
    const { acceptance, workspace, workerHost, abortSignal } = this.options;
    for (const check of acceptance.checks) {
      throwIfAborted(abortSignal);
      const startedAt = performance.now();
      const { exitCode, output } = await this.options.runCommand(check.run, workspace, {
        timeoutMs: check.timeoutMs,
        workerHost,
        abortSignal,
        issue,
      });
      const result: AcceptanceCheckResult = {
        name: check.name,
        passed: exitCode === 0,
        exitCode,
        durationMs: Math.round(performance.now() - startedAt),
        // A passing check's output is noise in prompts, receipts and stored history.
        output: exitCode === 0 ? "" : tail(output, maxCheckOutputChars),
      };
      report.checks.push(result);
      this.publish(report, "checking");
    }
  }

  private async review(
    issue: Issue,
    report: AcceptanceReport,
    review: AcceptanceReviewSettings,
    before: Revision | null,
  ): Promise<AcceptanceReviewResult> {
    const { settings, workspace, workerHost, abortSignal } = this.options;
    const agentKind = review.agent ?? settings.agent.kind;
    const reviewSettings = { ...settings, agent: { ...settings.agent, kind: agentKind } };
    const executor = await this.options.executorFactory(reviewSettings);
    const sessionKey = `review-${(this.reviewSessions += 1)}`;
    let text = "";
    const session = await executor.startSession({
      workspace,
      workerHost,
      issue,
      settings: reviewSettings,
      // A reviewer that can write to the tracker could approve its own reading of the issue.
      tools: "none",
      onUpdate: (update) => {
        text = tailOf(text + agentText(update), maxReviewTextChars);
        this.forward(report, sessionKey, update);
      },
    });
    let stopping: Promise<void> | undefined;
    const stop = async (): Promise<void> => (stopping ??= session.stop());
    const ask = async (prompt: string) => {
      text = "";
      await withSessionAbort(
        async () => executor.runTurn(session, prompt, issue),
        stop,
        abortSignal,
      );
      return parseVerdict(text);
    };
    try {
      const verdict =
        (await ask(reviewPrompt(issue, report, review.instructions))) ??
        (await ask(verdictReminderPrompt()));
      if (!verdict) throw new Error(`acceptance_review_inconclusive: ${agentKind} gave no verdict`);
      if (await this.alteredSince(before)) {
        throw new Error(`acceptance_review_tampered: ${agentKind} changed the work under review`);
      }
      return { agentKind, ...verdict };
    } finally {
      await stop();
    }
  }

  /**
   * Show the reviewer's activity in the run's own stream. Session and process identity stay with
   * the implementer, and turn events are withheld because they would count as its turns.
   */
  private forward(report: AcceptanceReport, sessionKey: string, update: AgentUpdate): void {
    const { sessionId: _sessionId, executorPid: _executorPid, ...rest } = update;
    const merged = this.options.usage.merge(sessionKey, rest);
    if (update.type === "session_notification" || update.type === "stderr") {
      this.options.onUpdate(merged);
    } else if (merged.usage) {
      this.publish(report, "reviewing", {
        usage: merged.usage,
        ...(merged.usageKind && { usageKind: merged.usageKind }),
      });
    }
  }

  private async readRevision(): Promise<Revision | null> {
    const { workspace, workerHost, abortSignal } = this.options;
    const { output } = await this.options.runCommand(revisionCommand, workspace, {
      timeoutMs: revisionTimeoutMs,
      workerHost,
      abortSignal,
    });
    const match = /^lorenz-revision ([0-9a-f]+) ([0-9a-f]+) ([0-9a-f]+)$/m.exec(output);
    if (!match) return null;
    const [, head, tree, headTree] = match as unknown as [string, string, string, string];
    return { head, tree, dirty: tree !== headTree };
  }

  private async alteredSince(before: Revision | null): Promise<boolean> {
    if (!before) return false;
    const after = await this.readRevision();
    if (after?.head !== before.head) return true;
    if (after.tree === before.tree) return false;
    const { workspace, workerHost, abortSignal } = this.options;
    const { exitCode, output } = await this.options.runCommand(
      alteredFilesCommand(before.tree, after.tree),
      workspace,
      { timeoutMs: revisionTimeoutMs, workerHost, abortSignal },
    );
    return exitCode !== 0 || /^lorenz-altered /m.test(output);
  }

  private async transition(issue: Issue, state: string): Promise<Issue> {
    await this.options.transitionIssue(issue, state);
    try {
      const refreshed = await this.options.fetchIssue(issue);
      if (sameState(refreshed.state, state)) return refreshed;
    } catch (error) {
      throwIfAborted(this.options.abortSignal);
      this.warn(`Ignoring issue refresh failure after acceptance: ${errorMessage(error)}`);
    }
    // The tracker accepted the transition; a read that lags behind it must not undo it here.
    return { ...issue, state };
  }

  private async comment(issue: Issue, report: AcceptanceReport): Promise<void> {
    if (!this.options.commentIssue) return;
    try {
      await this.options.commentIssue(issue, receiptComment(report));
    } catch (error) {
      this.warn(`Ignoring acceptance receipt failure: ${errorMessage(error)}`);
    }
  }

  /** Checks are silent, so keep the run visibly alive for stall detection while they execute. */
  private async withProgress<T>(report: AcceptanceReport, work: () => Promise<T>): Promise<T> {
    const { settings } = this.options;
    const stallTimeoutMs = settings.agents[settings.agent.kind]?.stallTimeoutMs ?? 0;
    const intervalMs =
      stallTimeoutMs > 0
        ? Math.min(maxProgressIntervalMs, Math.max(1, Math.floor(stallTimeoutMs / 3)))
        : maxProgressIntervalMs;
    const timer = setInterval(() => this.publish(report, report.phase), intervalMs);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  private publish(
    report: AcceptanceReport,
    phase: AcceptancePhase,
    usage: Pick<AgentUpdate, "usage" | "usageKind"> = {},
  ): void {
    report.phase = phase;
    this.options.onUpdate({
      type: "acceptance",
      message: { ...report, checks: [...report.checks] },
      workspacePath: this.options.workspace,
      timestamp: new Date(),
      ...usage,
    });
  }

  private warn(message: string): void {
    this.options.onUpdate({ type: "stderr", workspacePath: this.options.workspace, message });
  }
}

function agentText(update: AgentUpdate): string {
  if (update.type !== "session_notification") return "";
  const notification = update.message.update;
  if (notification?.sessionUpdate !== "agent_message_chunk") return "";
  return notification.content.type === "text" ? notification.content.text : "";
}

function sameState(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function tailOf(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(-maxChars);
}

/** Test runners print their summary last, so keep the end. */
function tail(output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  return `[${output.length - maxChars} earlier characters omitted]\n${output.slice(-maxChars)}`;
}
