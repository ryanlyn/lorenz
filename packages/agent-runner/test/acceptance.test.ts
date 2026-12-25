import type { SessionNotification } from "@agentclientprotocol/sdk";
import { parseConfig } from "@lorenz/config";
import type { AcceptanceReport, AgentUpdate, Issue, Settings } from "@lorenz/domain";
import { assert } from "@lorenz/test-utils";
import { describe, test } from "vitest";

import { parseVerdict, repairPrompt, reviewPrompt } from "../src/acceptance-prompts.js";
import {
  AcceptanceExhaustedError,
  runAgentAttempt,
  type RunAgentAttemptAdapters,
} from "../src/index.js";

const ACCEPT = '```json\n{"verdict":"accept","summary":"Does what was asked.","findings":[]}\n```';
const REJECT =
  'Looked closely.\n```json\n{"verdict":"reject","summary":"Empty input crashes.","findings":["parse(\\"\\") throws"]}\n```';

function acceptanceSettings(overrides: Record<string, unknown> = {}): Settings {
  return parseConfig({
    tracker: { active_states: ["Todo", "In Progress"], terminal_states: ["Done", "Cancelled"] },
    agent: { kind: "codex", max_turns: 2 },
    acceptance: {
      state: "In Review",
      accepted_state: "Done",
      checks: [{ name: "tests", run: "pnpm test" }],
      ...overrides,
    },
  });
}

interface ScenarioOptions {
  settings?: Settings;
  issueState?: string;
  /** Exit status of successive check runs; the last one repeats. */
  checkExits?: Array<number | null | Error>;
  /** Reviewer replies, one per prompt. */
  reviews?: string[];
  /** Called after each implementer turn; defaults to requesting acceptance. */
  onImplementerTurn?: (turn: number, issue: Issue) => void;
  onReview?: (issue: Issue) => void;
  /** Workspace revision reported for successive reads; the last one repeats. */
  revisions?: string[];
  commentIssue?: (body: string) => Promise<void>;
}

function text(value: string): AgentUpdate {
  return {
    type: "session_notification",
    sessionId: "reviewer",
    message: {
      sessionId: "reviewer",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
    } as SessionNotification,
  };
}

function toolCall(): AgentUpdate {
  return {
    type: "session_notification",
    message: {
      sessionId: "implementer",
      update: { sessionUpdate: "tool_call", toolCallId: "1", title: "edit" },
    } as SessionNotification,
  };
}

async function scenario(options: ScenarioOptions = {}) {
  const settings = options.settings ?? acceptanceSettings();
  const issue: Issue = {
    id: "issue-1",
    identifier: "MT-1",
    title: "Handle empty input",
    description: "parse must return an empty list for empty input",
    state: options.issueState ?? "In Progress",
    stateType: "started",
    labels: [],
    blockers: [],
  };
  const log: string[] = [];
  const updates: AgentUpdate[] = [];
  const implementerPrompts: string[] = [];
  const reviewerPrompts: string[] = [];
  const reviewerSessions: Array<{ kind: string; tools: string | undefined }> = [];
  const comments: string[] = [];
  const checkExits = [...(options.checkExits ?? [0])];
  const reviews = [...(options.reviews ?? [])];
  const revisions = [...(options.revisions ?? ["abc123 def456 def456"])];
  const next = <T>(values: T[]): T => (values.length > 1 ? values.shift()! : values[0]!);

  const adapters: Partial<RunAgentAttemptAdapters> = {
    createWorkspaceForIssue: async () => "/work/MT-1",
    runHook: async () => {},
    runWorkspaceCommand: async (command) => {
      if (command.includes("lorenz-revision")) {
        return { exitCode: 0, output: `profile noise\nlorenz-revision ${next(revisions)}\n` };
      }
      const exit = next(checkExits);
      if (exit instanceof Error) throw exit;
      log.push(`check:${command}:${exit}`);
      return { exitCode: exit, output: exit === 0 ? "ok" : "1 test failed" };
    },
    executorFactory: (sessionSettings) => {
      const kind = sessionSettings.agent.kind;
      let onUpdate: ((update: AgentUpdate) => void) | undefined;
      let reviewer = false;
      return {
        kind,
        async startSession(input) {
          onUpdate = input.onUpdate;
          reviewer = input.tools === "none";
          if (reviewer) reviewerSessions.push({ kind, tools: input.tools });
          return {
            agentKind: kind,
            sessionId: reviewer ? "reviewer" : "implementer",
            executorPid: "1",
            stop: async () => {
              log.push(reviewer ? "stop:reviewer" : "stop:implementer");
            },
          };
        },
        async runTurn(_session, prompt) {
          if (reviewer) {
            reviewerPrompts.push(prompt);
            options.onReview?.(issue);
            onUpdate?.({
              ...text(reviews.shift() ?? "no verdict"),
              usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
              usageKind: "cumulative",
            });
            onUpdate?.({
              type: "turn_completed",
              message: { response: { stopReason: "end_turn" } },
              sessionId: "reviewer",
            });
            return [];
          }
          implementerPrompts.push(prompt);
          log.push("implement");
          onUpdate?.({
            ...toolCall(),
            usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
            usageKind: "cumulative",
          });
          if (options.onImplementerTurn)
            options.onImplementerTurn(implementerPrompts.length, issue);
          else issue.state = "In Review";
          return [];
        },
      };
    },
  };

  const outcome = await runAgentAttempt({
    issue: { ...issue },
    workflow: {
      path: "/WORKFLOW.md",
      config: {},
      promptTemplate: "Do {{ issue.title }}",
      settings,
    },
    settings,
    adapters,
    onUpdate: (update) => updates.push(update),
    fetchIssue: async () => ({ ...issue }),
    transitionIssue: async (_issue, state) => {
      log.push(`transition:${state}`);
      issue.state = state;
    },
    commentIssue: async (_issue, body) => {
      if (options.commentIssue) await options.commentIssue(body);
      comments.push(body);
    },
  }).then(
    (result) => ({ result, error: null }),
    (error: unknown) => ({ result: null, error }),
  );

  const reports = updates
    .filter((update) => update.type === "acceptance")
    .map((update) => update.message as AcceptanceReport);
  return {
    ...outcome,
    issue,
    log,
    updates,
    reports,
    implementerPrompts,
    reviewerPrompts,
    reviewerSessions,
    comments,
  };
}

describe("acceptance gate", () => {
  test("Lorenz, not the agent, closes work whose checks pass", async () => {
    const run = await scenario();

    assert.equal(run.error, null);
    assert.deepEqual(run.log, [
      "implement",
      "check:pnpm test:0",
      "transition:Done",
      "stop:implementer",
    ]);
    assert.equal(run.result?.finalIssue?.state, "Done");
    const final = run.reports.at(-1)!;
    assert.equal(final.phase, "accepted");
    assert.equal(final.revision, "abc123");
    assert.equal(final.dirty, false);
    assert.match(run.comments[0]!, /passed on round 1 of 3/);
  });

  test("a failing check sends the evidence back into the same session", async () => {
    const run = await scenario({ checkExits: [1, 0] });

    assert.equal(run.error, null);
    assert.deepEqual(run.log, [
      "implement",
      "check:pnpm test:1",
      "transition:In Progress",
      "implement",
      "check:pnpm test:0",
      "transition:Done",
      "stop:implementer",
    ]);
    assert.match(run.implementerPrompts[1]!, /round 1 of 3/);
    assert.match(run.implementerPrompts[1]!, /1 test failed/);
    assert.match(run.implementerPrompts[1]!, /move the issue back to "In Review"/);
    assert.deepEqual(
      run.reports.map((report) => report.phase).filter((phase) => phase !== "checking"),
      ["rejected", "accepted"],
    );
  });

  test("a check that times out fails", async () => {
    const run = await scenario({ checkExits: [null, 0] });
    assert.equal(run.error, null);
    assert.match(run.implementerPrompts[1]!, /tests \(timed out/);
  });

  test("stops after max_rounds and leaves the issue for a person", async () => {
    const run = await scenario({
      settings: acceptanceSettings({ max_rounds: 2 }),
      checkExits: [1],
    });

    assert.ok(run.error instanceof AcceptanceExhaustedError);
    assert.equal(run.implementerPrompts.length, 2);
    assert.equal(run.issue.state, "In Review");
    assert.equal(run.reports.at(-1)!.phase, "exhausted");
    assert.match(run.comments[0]!, /needs a person/);
  });

  test("repair rounds are not cut short by max_turns", async () => {
    const settings = acceptanceSettings();
    settings.agent.maxTurns = 1;
    const run = await scenario({ settings, checkExits: [1, 1, 0] });
    assert.equal(run.error, null);
    assert.equal(run.implementerPrompts.length, 3);
    assert.equal(run.issue.state, "Done");
  });

  test("an issue already awaiting acceptance is verified without starting an agent", async () => {
    const run = await scenario({ issueState: "In Review" });
    assert.equal(run.error, null);
    assert.equal(run.implementerPrompts.length, 0);
    assert.equal(run.result?.turnCount, 0);
    assert.equal(run.issue.state, "Done");
  });

  test("a fresh agent gets the task and the evidence when a resumed issue is rejected", async () => {
    const run = await scenario({ issueState: "In Review", checkExits: [1, 0] });
    assert.equal(run.error, null);
    assert.match(run.implementerPrompts[0]!, /Do Handle empty input/);
    assert.match(run.implementerPrompts[0]!, /1 test failed/);
  });

  test("work is not verified until the agent asks", async () => {
    const run = await scenario({
      onImplementerTurn: (turn, issue) => {
        if (turn === 2) issue.state = "In Review";
      },
    });
    assert.deepEqual(run.log.slice(0, 3), ["implement", "implement", "check:pnpm test:0"]);
  });

  test("a check that cannot run is an error, not a verdict", async () => {
    const run = await scenario({ checkExits: [new Error("ssh_connection_failed: worker-1")] });
    assert.match(String(run.error), /ssh_connection_failed/);
    assert.equal(run.issue.state, "In Review");
    assert.equal(run.implementerPrompts.length, 1);
  });

  test("a failed receipt does not undo an accepted result", async () => {
    const run = await scenario({
      commentIssue: async () => Promise.reject(new Error("tracker down")),
    });
    assert.equal(run.error, null);
    assert.equal(run.issue.state, "Done");
    assert.ok(run.updates.some((update) => /receipt failure/.test(String(update.message))));
  });

  test("refuses to run ensembles", async () => {
    const settings = acceptanceSettings();
    settings.agent.ensembleSize = 2;
    const run = await scenario({ settings });
    assert.match(String(run.error), /acceptance_unsupported/);
  });
});

describe("independent review", () => {
  const withReview = (): Settings =>
    acceptanceSettings({ review: { agent: "claude", instructions: "Mind the public API." } });

  test("a separate agent reviews, without tracker tools", async () => {
    const run = await scenario({ settings: withReview(), reviews: [ACCEPT] });

    assert.equal(run.error, null);
    assert.deepEqual(run.reviewerSessions, [{ kind: "claude", tools: "none" }]);
    assert.match(run.reviewerPrompts[0]!, /parse must return an empty list/);
    assert.match(run.reviewerPrompts[0]!, /Mind the public API/);
    assert.equal(run.result?.agentKind, "codex");
    assert.equal(run.reports.at(-1)!.review?.agentKind, "claude");
    assert.equal(run.issue.state, "Done");
  });

  test("a rejection returns the findings to the implementer", async () => {
    const run = await scenario({ settings: withReview(), reviews: [REJECT, ACCEPT] });
    assert.equal(run.error, null);
    assert.match(run.implementerPrompts[1]!, /parse\(""\) throws/);
    assert.equal(run.reviewerSessions.length, 2);
    assert.equal(run.issue.state, "Done");
  });

  test("failing checks skip the review", async () => {
    const run = await scenario({
      settings: withReview(),
      checkExits: [1, 0],
      reviews: [ACCEPT],
    });
    assert.equal(run.error, null);
    assert.equal(run.reviewerSessions.length, 1);
  });

  test("asks once more for an unreadable verdict, then fails closed", async () => {
    const recovered = await scenario({ settings: withReview(), reviews: ["LGTM!", ACCEPT] });
    assert.equal(recovered.error, null);
    assert.equal(recovered.reviewerPrompts.length, 2);

    const inconclusive = await scenario({ settings: withReview(), reviews: ["LGTM!", "Really."] });
    assert.match(String(inconclusive.error), /acceptance_review_inconclusive/);
    assert.equal(inconclusive.issue.state, "In Review");
    assert.ok(inconclusive.log.includes("stop:reviewer"));
  });

  test("discards a review that changed the work", async () => {
    const run = await scenario({
      settings: withReview(),
      reviews: [ACCEPT],
      revisions: ["abc123 def456 def456", "abc999 999999 999999"],
    });
    assert.match(String(run.error), /acceptance_review_tampered/);
    assert.equal(run.issue.state, "In Review");
  });

  test("a person moving the issue during review wins", async () => {
    const run = await scenario({
      settings: withReview(),
      reviews: [ACCEPT],
      onReview: (issue) => {
        issue.state = "Cancelled";
      },
    });
    assert.equal(run.error, null);
    assert.equal(run.issue.state, "Cancelled");
    assert.ok(!run.log.some((entry) => entry.startsWith("transition:")));
  });

  test("reviewer activity adds to the run's usage without posing as its session", async () => {
    const run = await scenario({ settings: withReview(), reviews: [ACCEPT] });
    const last = run.updates.filter((update) => update.usage).at(-1)!;
    assert.deepEqual(last.usage, { inputTokens: 105, outputTokens: 11, totalTokens: 116 });
    assert.ok(!run.updates.some((update) => update.sessionId === "reviewer"));
    assert.ok(!run.updates.some((update) => update.type === "turn_completed"));
  });
});

describe("acceptance prompts", () => {
  const report: AcceptanceReport = {
    phase: "rejected",
    round: 1,
    maxRounds: 3,
    checks: [
      { name: "lint", passed: false, exitCode: 2, durationMs: 1200, output: "```\nbad\n```" },
    ],
    review: null,
    revision: null,
    dirty: false,
  };

  test("the last well-formed verdict wins", () => {
    assert.equal(parseVerdict(`${ACCEPT}\nOn reflection:\n${REJECT}`)?.verdict, "reject");
    assert.equal(parseVerdict('{"verdict":"accept"}')?.verdict, "accept");
  });

  test("ambiguous or unactionable verdicts are not verdicts", () => {
    assert.equal(parseVerdict("I accept this."), null);
    assert.equal(parseVerdict('```json\n{"verdict":"maybe"}\n```'), null);
    assert.equal(parseVerdict('```json\n{"verdict":"reject","findings":[]}\n```'), null);
  });

  test("check output cannot break out of its fence", () => {
    assert.match(repairPrompt(report, "In Review"), /````\n```\nbad\n```\n````/);
  });

  test("an issue without a description is still reviewable", () => {
    const issue = { identifier: "MT-1", title: "T", description: null } as unknown as Issue;
    assert.match(reviewPrompt(issue, { ...report, checks: [] }, null), /\(no description\)/);
  });
});
