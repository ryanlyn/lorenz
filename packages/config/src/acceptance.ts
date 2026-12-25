import type { AcceptanceSettings, Settings } from "@lorenz/domain";

import type { AcceptanceRaw } from "./schemas.js";

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_CHECK_TIMEOUT_MS = 600_000;

const sameState = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const includesState = (states: readonly string[], state: string): boolean =>
  states.some((candidate) => sameState(candidate, state));

/**
 * Resolve the `acceptance:` section and make its handoff state dispatchable.
 *
 * The handoff state joins `tracker.active_states` here rather than being a second list operators
 * must keep in sync: candidate fetches, reconciliation and retries then treat an issue awaiting
 * verification like any other live work, including after a daemon restart.
 */
export function applyAcceptance(settings: Settings, raw: AcceptanceRaw): void {
  const { activeStates, terminalStates } = settings.tracker;
  const state = raw.state.trim();
  const acceptedState = raw.acceptedState.trim();

  if (includesState(terminalStates, state)) {
    throw new Error(`acceptance.state must not be a terminal state: ${state}`);
  }
  if (sameState(state, acceptedState)) {
    throw new Error("acceptance.accepted_state must differ from acceptance.state");
  }
  if (includesState(activeStates, acceptedState)) {
    throw new Error(
      `acceptance.accepted_state must not be an active state, or accepted work would be dispatched again: ${acceptedState}`,
    );
  }

  const others = activeStates.filter((candidate) => !sameState(candidate, state));
  const reworkState =
    raw.reworkState?.trim() ??
    others.find((candidate) => sameState(candidate, "In Progress")) ??
    others[0];
  if (reworkState === undefined) {
    throw new Error("acceptance.rework_state is required when no other active state exists");
  }
  if (sameState(reworkState, state) || !includesState(activeStates, reworkState)) {
    throw new Error(
      `acceptance.rework_state must be one of tracker.active_states other than acceptance.state: ${reworkState}`,
    );
  }

  const acceptance: AcceptanceSettings = {
    state,
    acceptedState,
    reworkState,
    maxRounds: raw.maxRounds ?? DEFAULT_MAX_ROUNDS,
    checks: (raw.checks ?? []).map((check) => ({
      name: check.name?.trim() ?? check.run.trim().split("\n", 1)[0]!,
      run: check.run,
      timeoutMs: check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    })),
    review:
      raw.review === undefined
        ? null
        : {
            agent: raw.review?.agent?.trim() ?? null,
            instructions: raw.review?.instructions?.trim() || null,
          },
  };
  if (acceptance.checks.length === 0 && acceptance.review === null) {
    throw new Error("acceptance requires at least one entry in acceptance.checks or a review");
  }

  settings.acceptance = acceptance;
  if (!includesState(activeStates, state)) {
    settings.tracker.activeStates = [...activeStates, state];
  }
}

/** Cross-section rules that need the fully resolved settings. */
export function validateAcceptance(settings: Settings): void {
  const { acceptance } = settings;
  if (!acceptance) return;
  if (settings.workspace.isolation === "none") {
    throw new Error(
      "acceptance requires workspace.isolation: per-agent; evidence from a shared workspace cannot be attributed to one issue",
    );
  }
  if (settings.agent.ensembleSize > 1) {
    throw new Error(
      "acceptance requires agent.ensemble_size: 1; competing slots would move the same issue",
    );
  }
  const reviewer = acceptance.review?.agent;
  if (reviewer && !settings.agents[reviewer]) {
    throw new Error(`acceptance.review.agent is not a configured agent: ${reviewer}`);
  }
}
