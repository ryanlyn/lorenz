import { assert } from "@lorenz/test-utils";
import { describe, test } from "vitest";

import { parseConfig, settingsForIssueState } from "../src/index.js";
import { validateAcceptance } from "../src/acceptance.js";

const parse = (acceptance: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  parseConfig({
    tracker: { active_states: ["Todo", "In Progress"], terminal_states: ["Done", "Cancelled"] },
    ...rest,
    acceptance: {
      state: "In Review",
      accepted_state: "Done",
      checks: [{ run: "true" }],
      ...acceptance,
    },
  });

describe("acceptance config", () => {
  test("is absent by default", () => {
    const settings = parseConfig({});
    assert.equal(settings.acceptance, undefined);
    assert.ok(!settings.tracker.activeStates.includes("In Review"));
  });

  test("resolves defaults and makes the handoff state active", () => {
    const settings = parse({
      checks: [{ run: "pnpm test\npnpm lint" }, { name: "types", run: "tsc", timeout_ms: 5000 }],
      review: null,
    });
    assert.deepEqual(settings.tracker.activeStates, ["Todo", "In Progress", "In Review"]);
    assert.deepEqual(settings.acceptance, {
      state: "In Review",
      acceptedState: "Done",
      reworkState: "In Progress",
      maxRounds: 3,
      checks: [
        { name: "pnpm test", run: "pnpm test\npnpm lint", timeoutMs: 600_000 },
        { name: "types", run: "tsc", timeoutMs: 5000 },
      ],
      review: { agent: null, instructions: null },
    });
  });

  test("survives per-state settings resolution as an independent copy", () => {
    const settings = parse({});
    const effective = settingsForIssueState(settings, "In Review");
    assert.deepEqual(effective.acceptance, settings.acceptance);
    assert.notEqual(effective.acceptance, settings.acceptance);
  });

  test("does not duplicate an already active handoff state", () => {
    const settings = parse({ state: "in progress", rework_state: "Todo" });
    assert.deepEqual(settings.tracker.activeStates, ["Todo", "In Progress"]);
  });

  test("a verified issue can wait for a person instead of closing", () => {
    assert.equal(
      parse({ accepted_state: "Human Review" }).acceptance?.acceptedState,
      "Human Review",
    );
  });

  test.each([
    [{ state: "Done" }, /must not be a terminal state/],
    [{ accepted_state: "in review" }, /must differ/],
    [{ accepted_state: "Todo" }, /must not be an active state/],
    [{ rework_state: "Backlog" }, /rework_state must be one of/],
    [{ rework_state: "In Review" }, /rework_state must be one of/],
    [{ checks: [] }, /requires at least one/],
    [{ max_rounds: 0 }, /acceptance.max_rounds/],
    [{ checks: [{ run: " " }] }, /must not be blank/],
    [{ chekcs: [] }, /chekcs/],
  ])("rejects %j", (acceptance, message) => {
    assert.throws(() => parse(acceptance), message);
  });

  test("rejects combinations whose evidence could not be trusted", () => {
    assert.throws(
      () => validateAcceptance(parse({}, { workspace: { isolation: "none" } })),
      /per-agent/,
    );
    assert.throws(
      () => validateAcceptance(parse({}, { agent: { ensemble_size: 2 } })),
      /ensemble_size/,
    );
    assert.throws(
      () => validateAcceptance(parse({ review: { agent: "nobody" } })),
      /not a configured agent: nobody/,
    );
    validateAcceptance(parse({ review: { agent: "claude" } }));
  });
});
