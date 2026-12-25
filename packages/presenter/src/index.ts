import type {
  RuntimeDaemonStatus,
  RuntimeRunHistoryEntry,
  RuntimeRunningEntry,
  RuntimeSnapshot,
} from "@lorenz/runtime-events";
import { humanizeAgentMessage } from "@lorenz/humanize";
import {
  acceptanceSummary,
  dispatchBlockReasonLabel,
  durationMs,
  redactDiagnosticText,
  redactDiagnosticValue,
  type AcceptanceReport,
  type UsageTotals,
} from "@lorenz/domain";

import {
  daemonPayloadSchema,
  issuePayloadSchema,
  opsStatePayloadSchema,
  runsResultPayloadSchema,
  type AcceptancePayload,
  type ClaimStorePayload,
  type DaemonPayload,
  type IssuePayload,
  type OpsStatePayload,
  type RunPayload,
  type RunsResultPayload,
  type UsageTotalsPayload,
  type TokensPayload,
} from "./schemas.js";

// Re-export every payload schema and its derived type so consumers (the dashboard, the CLI client)
// import the same names from `@lorenz/presenter`.
export * from "./schemas.js";

export interface PresenterParams {
  [key: string]: string | boolean | number | undefined;
}

type RunsPayloadResult = { status: "ok"; payload: RunsResultPayload } | { status: "run_not_found" };

export function statePayload(snapshot: RuntimeSnapshot, generatedAt = nowIso()): OpsStatePayload {
  return opsStatePayloadSchema.parse({
    generated_at: generatedAt,
    counts: {
      running: snapshot.running.length,
      retrying: snapshot.retrying.length,
      exhausted: snapshot.exhausted?.length ?? 0,
      blocked: snapshot.blocked.length,
    },
    blocked_by_reason: blockedByReasonPayload(snapshot.blocked),
    running: snapshot.running.map(runningEntryPayload),
    retrying: snapshot.retrying.map((entry) => ({
      issue_id: entry.issueId,
      issue_identifier: entry.issueIdentifier,
      issue_url: entry.issueUrl ?? null,
      attempt: entry.attempt,
      due_at: entry.dueAtIso,
      error: entry.error === undefined ? null : redactDiagnosticText(entry.error),
      worker_host: entry.workerHost ?? null,
      workspace_path: entry.workspacePath ?? null,
    })),
    exhausted: (snapshot.exhausted ?? []).map((entry) => ({
      issue_id: entry.issueId,
      issue_identifier: entry.issueIdentifier,
      issue_url: entry.issueUrl ?? null,
      slot_index: entry.slotIndex,
      ...exhaustionDetailsPayload(entry),
    })),
    blocked: snapshot.blocked.map(blockedEntryPayload),
    usage_totals: usagePayload(snapshot.usageTotals),
    rate_limits: redactDiagnosticValue(snapshot.rateLimits),
    claim_store: claimStorePayload(snapshot.claimStore),
    daemon: daemonPayload(snapshot.daemon),
  });
}

export function daemonPayload(snapshot: RuntimeDaemonStatus | undefined): DaemonPayload | null {
  if (!snapshot) return null;
  return daemonPayloadSchema.parse({
    owner_id: snapshot.ownerId,
    pid: snapshot.pid,
    hostname: snapshot.hostname,
    started_at: snapshot.startedAt,
    workflow_path: snapshot.workflowPath,
    workspace_root: snapshot.workspaceRoot,
    lock_path: snapshot.lockPath,
    endpoint: { ...snapshot.endpoint },
    heartbeat_at: snapshot.heartbeatAt,
    heartbeat_age_ms: snapshot.heartbeatAgeMs,
    stale: snapshot.stale,
    leadership_store_kind: snapshot.leadershipStoreKind,
  });
}

function claimStorePayload(snapshot: RuntimeSnapshot["claimStore"]): ClaimStorePayload | null {
  if (!snapshot) return null;
  return {
    kind: snapshot.kind,
    owner_id: snapshot.ownerId,
    capabilities: {
      crash_recovery: snapshot.capabilities.crashRecovery,
      shared_across_processes: snapshot.capabilities.sharedAcrossProcesses,
      retry_durability: snapshot.capabilities.retryDurability,
    },
    hydrated_at: snapshot.hydratedAt,
    transactions_applied: snapshot.transactionsApplied,
    last_operation: snapshot.lastOperation,
    last_checkpoint_at: snapshot.lastCheckpointAt,
  };
}

export function issuePayload(
  snapshot: RuntimeSnapshot,
  issueIdentifier: string,
): { status: "ok"; payload: IssuePayload } | { status: "issue_not_found" } {
  const running = snapshot.running.find((entry) => entry.issueIdentifier === issueIdentifier);
  const retry = snapshot.retrying.find((entry) => entry.issueIdentifier === issueIdentifier);
  const exhausted = snapshot.exhausted?.find((entry) => entry.issueIdentifier === issueIdentifier);
  if (!running && !retry && !exhausted) return { status: "issue_not_found" };
  const currentRetryAttempt = issueCurrentRetryAttempt(running, retry, exhausted);
  const lastError = retry?.error ?? exhausted?.error;

  return {
    status: "ok",
    payload: issuePayloadSchema.parse({
      issue_identifier: issueIdentifier,
      issue_id: running?.issueId ?? retry?.issueId ?? exhausted?.issueId ?? null,
      status: running ? "running" : retry ? "retrying" : "exhausted",
      workspace: {
        path: running?.workspacePath ?? retry?.workspacePath ?? exhausted?.workspacePath ?? null,
        host: running?.workerHost ?? retry?.workerHost ?? exhausted?.workerHost ?? null,
      },
      attempts: {
        restart_count: Math.max(currentRetryAttempt - 1, 0),
        current_retry_attempt: currentRetryAttempt,
      },
      running: running ? runningIssuePayload(running) : null,
      retry: retry
        ? {
            attempt: retry.attempt,
            due_at: retry.dueAtIso,
            error: retry.error === undefined ? null : redactDiagnosticText(retry.error),
            worker_host: retry.workerHost ?? null,
            workspace_path: retry.workspacePath ?? null,
          }
        : null,
      exhausted: exhausted ? exhaustionDetailsPayload(exhausted) : null,
      logs: { codex_session_logs: [] },
      recent_events: running?.lastEventAt
        ? [
            {
              at: running.lastEventAt,
              event: running.lastEvent ?? null,
              message: summarizeMessage(running.lastMessage),
            },
          ]
        : [],
      last_error: lastError === undefined ? null : redactDiagnosticText(lastError),
      tracked: {},
    }),
  };
}

function issueCurrentRetryAttempt(
  running: RuntimeRunningEntry | undefined,
  retry: RuntimeSnapshot["retrying"][number] | undefined,
  exhausted: NonNullable<RuntimeSnapshot["exhausted"]>[number] | undefined,
): number {
  return running?.retryAttempt ?? retry?.attempt ?? Math.max((exhausted?.attempts ?? 1) - 1, 0);
}

function exhaustionDetailsPayload(entry: NonNullable<RuntimeSnapshot["exhausted"]>[number]) {
  return {
    attempts: entry.attempts,
    max_retry_attempts: entry.maxRetryAttempts,
    exhausted_at: entry.exhaustedAtIso,
    error: entry.error === undefined ? null : redactDiagnosticText(entry.error),
    worker_host: entry.workerHost ?? null,
    workspace_path: entry.workspacePath ?? null,
  };
}

export function runsPayload(
  snapshot: RuntimeSnapshot,
  params: PresenterParams,
  generatedAt = nowIso(),
): RunsPayloadResult {
  const logFile = snapshot.logFile ?? null;
  const runs = filterRuns(
    [
      ...snapshot.running.map((entry) => runningRunPayload(entry, logFile)),
      ...snapshot.runHistory.map((entry) => historyRunPayload(entry, logFile)),
    ],
    params,
  );

  if (truthyParam(params.cost)) {
    return runsResult({
      generated_at: generatedAt,
      view: "cost",
      summary: costSummaryPayload(runs),
    });
  }

  if (truthyParam(params.retries)) {
    return runsResult({ generated_at: generatedAt, view: "retries", issues: retriesPayload(runs) });
  }

  const requestedId = stringParam(params.id);
  if (requestedId !== null) {
    if (requestedId === "") return runsListPayload(generatedAt, runs, params);
    const run = runs.find((entry) => entry.id === requestedId);
    if (!run) return { status: "run_not_found" };
    return runsResult({
      generated_at: generatedAt,
      view: "run",
      run,
      related_runs: runs
        .filter((entry) => entry.id !== run.id && entry.issue_id === run.issue_id)
        .slice(0, 10),
    });
  }

  return runsListPayload(generatedAt, runs, params);
}

function runsResult(payload: unknown): RunsPayloadResult {
  return { status: "ok", payload: runsResultPayloadSchema.parse(payload) };
}

function runsListPayload(
  generatedAt: string,
  runs: RunPayload[],
  params: PresenterParams,
): RunsPayloadResult {
  return runsResult({
    generated_at: generatedAt,
    view: "runs",
    summary: runsSummaryPayload(runs),
    runs: runs.slice(0, limitParam(params.limit)),
  });
}

function runningRunPayload(entry: RuntimeRunningEntry, logFile: string | null): RunPayload {
  const usage = entry.usageTotals;
  return {
    id: entry.runId ?? `running-${entry.issueIdentifier}-${entry.slotIndex}`,
    issue_id: entry.issueId,
    issue_identifier: entry.issueIdentifier,
    issue_title: entry.issueTitle,
    state: entry.state,
    slot_index: entry.slotIndex,
    ensemble_size: entry.ensembleSize,
    agent_kind: entry.agentKind,
    outcome: "running",
    retry_attempt: entry.retryAttempt ?? 0,
    worker_host: entry.workerHost ?? null,
    workspace_path: entry.workspacePath ?? null,
    session_id: entry.sessionId ?? null,
    executor_pid: entry.executorPid ?? null,
    usage_totals: usagePayload(usage),
    turn_count: entry.turnCount,
    failure_reason: null,
    acceptance: acceptancePayload(entry.acceptance),
    last_event: entry.lastEvent ?? null,
    last_message: lastMessagePayload(entry),
    last_event_at: entry.lastEventAt ?? null,
    started_at: entry.startedAt,
    ended_at: null,
    duration_ms: durationSince(entry.startedAt),
    cost: { estimated_cost_usd: null },
    tokens: tokenPayload(usage),
    log_hints: logHints(
      logFile,
      entry.workspacePath ?? null,
      entry.sessionId ?? null,
      entry.issueIdentifier,
    ),
  };
}

function historyRunPayload(entry: RuntimeRunHistoryEntry, logFile: string | null): RunPayload {
  const usage = entry.usageTotals ?? {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    secondsRunning: 0,
  };
  return {
    id: entry.id,
    issue_id: entry.issueId,
    issue_identifier: entry.issueIdentifier,
    issue_title: entry.issueTitle ?? null,
    state: entry.state ?? null,
    slot_index: entry.slotIndex,
    ensemble_size: entry.ensembleSize ?? 1,
    agent_kind: entry.agentKind,
    outcome: entry.outcome,
    retry_attempt: entry.retryAttempt ?? 0,
    worker_host: entry.workerHost ?? null,
    workspace_path: entry.workspacePath ?? null,
    session_id: entry.sessionId ?? null,
    executor_pid: entry.executorPid ?? null,
    usage_totals: usagePayload(usage),
    turn_count: entry.turnCount,
    failure_reason: entry.error === undefined ? null : redactDiagnosticText(entry.error),
    acceptance: acceptancePayload(entry.acceptance),
    last_event: entry.lastEvent ?? null,
    last_message: lastMessagePayload(entry),
    last_event_at: entry.lastEventAt ?? null,
    started_at: entry.startedAt,
    ended_at: entry.endedAt,
    duration_ms: entry.durationMs ?? durationMs(entry.startedAt, entry.endedAt),
    cost: { estimated_cost_usd: null },
    tokens: tokenPayload(usage),
    log_hints: logHints(
      logFile,
      entry.workspacePath ?? null,
      entry.sessionId ?? null,
      entry.issueIdentifier,
    ),
  };
}

function acceptancePayload(report: AcceptanceReport | null | undefined): AcceptancePayload | null {
  if (!report) return null;
  const { review } = report;
  return {
    phase: report.phase,
    round: report.round,
    max_rounds: report.maxRounds,
    summary: acceptanceSummary(report),
    revision: report.revision,
    dirty: report.dirty,
    checks: report.checks.map((check) => ({
      name: check.name,
      passed: check.passed,
      exit_code: check.exitCode,
      duration_ms: check.durationMs,
      output: check.output,
    })),
    review: review && {
      agent_kind: review.agentKind,
      verdict: review.verdict,
      summary: review.summary,
      findings: review.findings,
    },
  };
}

/** The last message as one line; acceptance evidence already has a purpose-built one. */
function lastMessagePayload(entry: {
  lastEvent?: string | null | undefined;
  lastMessage?: unknown;
  acceptance?: AcceptanceReport | null | undefined;
}): string | null {
  if (entry.lastEvent === "acceptance" && entry.acceptance) {
    return acceptanceSummary(entry.acceptance);
  }
  return summarizeMessage(entry.lastMessage);
}

function blockedEntryPayload(entry: RuntimeSnapshot["blocked"][number]) {
  return {
    issue_id: entry.issueId,
    issue_identifier: entry.identifier,
    issue_url: entry.issueUrl ?? null,
    state: entry.state,
    reason: entry.reason,
    label: dispatchBlockReasonLabel(entry.reason),
    worker_host: entry.workerHost ?? null,
  };
}

function runningEntryPayload(entry: RuntimeRunningEntry) {
  return {
    issue_id: entry.issueId,
    issue_identifier: entry.issueIdentifier,
    issue_url: entry.issueUrl ?? null,
    state: entry.state,
    slot_index: entry.slotIndex,
    ensemble_size: entry.ensembleSize,
    worker_host: entry.workerHost ?? null,
    workspace_path: entry.workspacePath ?? null,
    session_id: entry.sessionId ?? null,
    turn_count: entry.turnCount,
    agent_kind: entry.agentKind,
    executor_pid: entry.executorPid ?? null,
    usage_totals: usagePayload(entry.usageTotals),
    last_event: entry.lastEvent ?? null,
    last_message: lastMessagePayload(entry),
    started_at: entry.startedAt,
    last_event_at: entry.lastEventAt ?? null,
    tokens: tokenPayload(entry.usageTotals),
  };
}

function runningIssuePayload(entry: RuntimeRunningEntry) {
  return {
    slot_index: entry.slotIndex,
    ensemble_size: entry.ensembleSize,
    retry_attempt: entry.retryAttempt ?? 0,
    worker_host: entry.workerHost ?? null,
    workspace_path: entry.workspacePath ?? null,
    session_id: entry.sessionId ?? null,
    turn_count: entry.turnCount,
    agent_kind: entry.agentKind,
    executor_pid: entry.executorPid ?? null,
    usage_totals: usagePayload(entry.usageTotals),
    state: entry.state,
    started_at: entry.startedAt,
    last_event: entry.lastEvent ?? null,
    last_message: lastMessagePayload(entry),
    last_event_at: entry.lastEventAt ?? null,
    tokens: tokenPayload(entry.usageTotals),
  };
}

function filterRuns(runs: RunPayload[], params: PresenterParams): RunPayload[] {
  let filtered = runs;
  const issue = stringParam(params.issue);
  if (issue !== null && issue !== "") {
    filtered = filtered.filter((run) => run.issue_identifier === issue || run.issue_id === issue);
  }
  if (truthyParam(params.failed)) {
    filtered = filtered.filter(
      (run) => run.outcome === "failed" || run.outcome === "stalled" || run.outcome === "exhausted",
    );
  }
  return filtered;
}

function runsSummaryPayload(runs: RunPayload[]) {
  return {
    total: runs.length,
    running: runs.filter((run) => run.outcome === "running").length,
    success: runs.filter((run) => run.outcome === "success").length,
    failed: runs.filter((run) => run.outcome === "failed").length,
    stalled: runs.filter((run) => run.outcome === "stalled").length,
    canceled: runs.filter((run) => run.outcome === "canceled").length,
    exhausted: runs.filter((run) => run.outcome === "exhausted").length,
  };
}

function costSummaryPayload(runs: RunPayload[]) {
  const byAgent = new Map<string, RunPayload[]>();
  for (const run of runs)
    byAgent.set(run.agent_kind, [...(byAgent.get(run.agent_kind) ?? []), run]);
  const totalTokens = sum(runs, (run) => run.tokens.total_tokens);
  return {
    totals: {
      run_count: runs.length,
      total_tokens: totalTokens,
      estimated_cost_usd: null,
    },
    by_agent: [...byAgent.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([agent, agentRuns]) => {
        const input = sum(agentRuns, (run) => run.tokens.input_tokens);
        const output = sum(agentRuns, (run) => run.tokens.output_tokens);
        const total = sum(agentRuns, (run) => run.tokens.total_tokens);
        return {
          agent_kind: agent,
          run_count: agentRuns.length,
          completed_count: agentRuns.filter((run) => run.outcome !== "running").length,
          input_tokens: input,
          output_tokens: output,
          total_tokens: total,
          average_total_tokens_per_run: agentRuns.length === 0 ? 0 : total / agentRuns.length,
          estimated_cost_usd: null,
        };
      }),
    top_runs: [...runs]
      .sort(
        (left, right) =>
          right.tokens.total_tokens - left.tokens.total_tokens || left.id.localeCompare(right.id),
      )
      .slice(0, 10),
  };
}

function retriesPayload(runs: RunPayload[]) {
  const grouped = new Map<string, RunPayload[]>();
  for (const run of runs)
    grouped.set(run.issue_identifier, [...(grouped.get(run.issue_identifier) ?? []), run]);
  return [...grouped.entries()]
    .map(([identifier, issueRuns]) => ({
      identifier,
      issueRuns,
      retryAttempts: distinctRetryAttempts(issueRuns),
    }))
    .filter(({ retryAttempts }) => retryAttempts.some((attempt) => attempt > 0))
    .map(({ identifier, issueRuns, retryAttempts }) => {
      const sortedRuns = [...issueRuns].sort(compareLatestRun);
      const latest = sortedRuns[0];
      return {
        issue_identifier: identifier,
        issue_id: latest?.issue_id ?? null,
        issue_title: latest?.issue_title ?? null,
        attempts: retryAttempts.length,
        latest_outcome: latest?.outcome ?? "unknown",
        total_tokens: sum(issueRuns, (run) => run.tokens.total_tokens),
        latest_run_id: latest?.id ?? null,
        latest_failure_reason: latest?.failure_reason ?? null,
      };
    })
    .sort((left, right) => {
      const attemptDelta = right.attempts - left.attempts;
      if (attemptDelta !== 0) return attemptDelta;
      const tokenDelta = right.total_tokens - left.total_tokens;
      if (tokenDelta !== 0) return tokenDelta;
      return left.issue_identifier.localeCompare(right.issue_identifier);
    });
}

function distinctRetryAttempts(runs: RunPayload[]): number[] {
  return [...new Set(runs.map((run) => run.retry_attempt))].sort((left, right) => left - right);
}

function usagePayload(usage: UsageTotals): UsageTotalsPayload {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    seconds_running: usage.secondsRunning,
  };
}

function tokenPayload(usage: UsageTotals): TokensPayload {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
  };
}

function logHints(
  logFile: string | null,
  workspacePath: string | null,
  sessionId: string | null,
  issueIdentifier: string,
) {
  return {
    lorenz_log_file: logFile,
    workspace_path: workspacePath,
    session_id: sessionId,
    issue_identifier: issueIdentifier,
  };
}

function blockedByReasonPayload(blocked: RuntimeSnapshot["blocked"]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const entry of blocked) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  return Object.fromEntries(counts);
}

function compareLatestRun(left: RunPayload, right: RunPayload): number {
  const timeDelta = runSortTime(right) - runSortTime(left);
  if (timeDelta !== 0) return timeDelta;
  return right.id.localeCompare(left.id);
}

function runSortTime(run: RunPayload): number {
  const value = run.ended_at ?? run.started_at;
  if (!value) return 0;
  return new Date(value).getTime();
}

function summarizeMessage(message: unknown): string | null {
  if (message === null || message === undefined) return null;
  return redactDiagnosticText(humanizeAgentMessage(message));
}

function truthyParam(value: string | boolean | number | undefined): boolean {
  return (
    value === true ||
    value === 1 ||
    value === "true" ||
    value === "1" ||
    value === "yes" ||
    value === "on"
  );
}

function stringParam(value: string | boolean | number | undefined): string | null {
  if (typeof value !== "string") return null;
  return value.trim();
}

function limitParam(value: string | boolean | number | undefined): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? "20"), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return 20;
  return Math.min(parsed, 200);
}

function durationSince(startedAt: string): number {
  const startedMs = new Date(startedAt).getTime();
  if (!Number.isFinite(startedMs)) return 0;
  return Math.max(0, Date.now() - startedMs);
}

function sum<T>(values: T[], callback: (value: T) => number): number {
  return values.reduce((total, value) => total + callback(value), 0);
}

function nowIso(): string {
  return new Date().toISOString();
}
