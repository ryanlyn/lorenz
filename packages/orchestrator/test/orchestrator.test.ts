import { chmod, stat } from "node:fs/promises";
import path from "node:path";

import { test } from "vitest";
import fc from "fast-check";
import Database from "better-sqlite3";
import { Orchestrator, normalizeIssue, parseConfig, slotKey } from "@lorenz/cli";
import { systemClock, type ClockPort, type Issue, type RunningEntry } from "@lorenz/domain";
import { assert, tempDir } from "@lorenz/test-utils";

import {
  AsyncPersistentClaimStore,
  createState,
  hydrateState,
  InMemoryClaimStore,
  PersistentClaimStore,
  serializeState,
  type AsyncClaimStoreBackend,
  type ClaimStoreBackend,
  type ClaimStoreCapabilities,
  type ClaimStoreCheckpoint,
  type SlotReservation,
} from "@lorenz/orchestrator";
import {
  CLAIM_STORE_SCHEMA_VERSION as TURSO_CLAIM_STORE_SCHEMA_VERSION,
  TursoClaimStoreBackend,
} from "@lorenz/orchestrator/turso";
import {
  CLAIM_STORE_SCHEMA_VERSION as SQLITE_CLAIM_STORE_SCHEMA_VERSION,
  SqliteClaimStoreBackend,
} from "@lorenz/orchestrator/sqlite";

function fakeClock(initial = new Date()) {
  let tick = initial.getTime();
  const clock: ClockPort & { advance(ms: number): void } = {
    now: () => new Date(tick),
    monotonicMs: () => tick,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    advance(ms: number) {
      tick += ms;
    },
  };
  return clock;
}

/** Claims on the pool-governed path, asserting the union arm and unwrapping the reservation. */
async function claimReservation(
  orchestrator: Orchestrator,
  issue: Issue,
): Promise<SlotReservation | null> {
  const result = await orchestrator.claimAsync(issue);
  if (result === null) return null;
  assert.equal(result.kind, "reserved");
  return result.kind === "reserved" ? result.reservation : null;
}

async function claimEntryAsync(
  orchestrator: Orchestrator,
  issue: Issue,
): Promise<RunningEntry | null> {
  const result = await orchestrator.claimAsync(issue);
  if (result === null) return null;
  assert.equal(result.kind, "running");
  return result.kind === "running" ? result.entry : null;
}

class MemoryCheckpointBackend implements ClaimStoreBackend {
  readonly kind = "memory-checkpoint";
  readonly capabilities: ClaimStoreCapabilities;
  saved: ClaimStoreCheckpoint[] = [];
  ownerHeartbeats = new Map<string, string>();
  exclusiveTransactions = 0;

  constructor(capabilities: Partial<ClaimStoreCapabilities> = {}) {
    this.capabilities = {
      crashRecovery: true,
      sharedAcrossProcesses: false,
      retryDurability: true,
      ...capabilities,
    };
  }

  load(): ClaimStoreCheckpoint | null {
    return this.saved.at(-1) ?? null;
  }

  save(checkpoint: ClaimStoreCheckpoint): void {
    this.saved.push(checkpoint);
  }

  heartbeatOwner(ownerId: string, at: Date): void {
    this.ownerHeartbeats.set(ownerId, at.toISOString());
  }

  ownerIsActive(ownerId: string, now: Date, staleMs: number): boolean {
    const heartbeatAt = this.ownerHeartbeats.get(ownerId);
    if (!heartbeatAt) return false;
    const heartbeatMs = Date.parse(heartbeatAt);
    return Number.isFinite(heartbeatMs) && now.getTime() - heartbeatMs <= staleMs;
  }

  withExclusiveTransaction<T>(run: () => T): T {
    this.exclusiveTransactions += 1;
    return run();
  }
}

class FailingSaveBackend extends MemoryCheckpointBackend {
  save(): void {
    throw new Error("checkpoint failed");
  }
}

class FailingCommitBackend extends MemoryCheckpointBackend {
  failCommit = false;

  override withExclusiveTransaction<T>(run: () => T): T {
    this.exclusiveTransactions += 1;
    const savedBefore = [...this.saved];
    const heartbeatsBefore = new Map(this.ownerHeartbeats);
    const result = run();
    if (this.failCommit) {
      this.saved = savedBefore;
      this.ownerHeartbeats = heartbeatsBefore;
      throw new Error("commit failed");
    }
    return result;
  }
}

class TransactionalMemoryCheckpointBackend extends MemoryCheckpointBackend {
  override withExclusiveTransaction<T>(run: () => T): T {
    this.exclusiveTransactions += 1;
    const savedBefore = [...this.saved];
    const heartbeatsBefore = new Map(this.ownerHeartbeats);
    try {
      return run();
    } catch (error) {
      this.saved = savedBefore;
      this.ownerHeartbeats = heartbeatsBefore;
      throw error;
    }
  }
}

class AsyncMemoryCheckpointBackend implements AsyncClaimStoreBackend {
  readonly kind = "async-memory-checkpoint";
  readonly capabilities: ClaimStoreCapabilities;
  saved: ClaimStoreCheckpoint[] = [];
  ownerHeartbeats = new Map<string, string>();
  exclusiveTransactions = 0;

  constructor(capabilities: Partial<ClaimStoreCapabilities> = {}) {
    this.capabilities = {
      crashRecovery: true,
      sharedAcrossProcesses: false,
      retryDurability: true,
      ...capabilities,
    };
  }

  async load(): Promise<ClaimStoreCheckpoint | null> {
    return this.saved.at(-1) ?? null;
  }

  async save(checkpoint: ClaimStoreCheckpoint): Promise<void> {
    this.saved.push(checkpoint);
  }

  async heartbeatOwner(ownerId: string, at: Date): Promise<void> {
    this.ownerHeartbeats.set(ownerId, at.toISOString());
  }

  async ownerIsActive(ownerId: string, now: Date, staleMs: number): Promise<boolean> {
    const heartbeatAt = this.ownerHeartbeats.get(ownerId);
    if (!heartbeatAt) return false;
    const heartbeatMs = Date.parse(heartbeatAt);
    return Number.isFinite(heartbeatMs) && now.getTime() - heartbeatMs <= staleMs;
  }

  async withExclusiveTransaction<T>(run: () => Promise<T>): Promise<T> {
    this.exclusiveTransactions += 1;
    return run();
  }
}

class AsyncTransactionalMemoryCheckpointBackend extends AsyncMemoryCheckpointBackend {
  override async withExclusiveTransaction<T>(run: () => Promise<T>): Promise<T> {
    this.exclusiveTransactions += 1;
    const savedBefore = [...this.saved];
    const heartbeatsBefore = new Map(this.ownerHeartbeats);
    try {
      return await run();
    } catch (error) {
      this.saved = savedBefore;
      this.ownerHeartbeats = heartbeatsBefore;
      throw error;
    }
  }
}

test("orchestrator wraps legacy injected state in an in-memory claim store", () => {
  const state = createState();
  const orchestrator = new Orchestrator(parseConfig(), systemClock, state);

  assert.equal(orchestrator.state, state);
  const status = orchestrator.claimStoreStatus();
  assert.equal(status.kind, "memory");
  assert.deepEqual(status.capabilities, {
    crashRecovery: false,
    sharedAcrossProcesses: false,
    retryDurability: false,
  });
  assert.equal(status.transactionsApplied, 0);
  assert.equal(status.lastOperation, null);
  assert.equal(status.lastCheckpointAt, null);
  assert.match(status.ownerId, /^memory:/);
});

test("orchestrator accepts an injected claim store and reports hydrated retry claims", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
  });
  const issue = normalizeIssue({
    id: "durable-retry",
    identifier: "MT-DURABLE-RETRY",
    title: "Durable retry",
    state: { name: "Todo", type: "unstarted" },
  });
  const state = createState();
  state.retryAttempts.set(slotKey(issue.id, 0), {
    issueId: issue.id,
    identifier: issue.identifier,
    issueUrl: null,
    attempt: 3,
    monotonicDeadlineMs: clock.monotonicMs() - 1,
    dueAtIso: "2025-12-31T23:59:59.999Z",
    slotIndex: 0,
    workerHost: "worker-a",
    workspacePath: "/tmp/lorenz/MT-DURABLE-RETRY",
    error: "previous run failed",
  });
  const store = new InMemoryClaimStore(state, {
    ownerId: "orchestrator-test",
    hydratedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const orchestrator = new Orchestrator(settings, clock, store);

  assert.equal(orchestrator.state, state);
  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);

  const retry = await claimEntryAsync(orchestrator, issue);
  assert.equal(retry?.retryAttempt, 3);
  assert.equal(retry?.workerHost, "worker-a");
  assert.equal(orchestrator.snapshot().retrying.length, 0);

  assert.deepEqual(orchestrator.snapshot().claimStore, {
    kind: "memory",
    ownerId: "orchestrator-test",
    capabilities: {
      crashRecovery: false,
      sharedAcrossProcesses: false,
      retryDurability: false,
    },
    hydratedAt: "2026-01-01T00:00:00.000Z",
    transactionsApplied: 2,
    lastOperation: "claim",
    lastCheckpointAt: null,
  });
});

test("orchestrator does not report ownership for absent claim slots", async () => {
  const orchestrator = new Orchestrator(parseConfig());

  assert.equal(await orchestrator.ownsClaimAsync("missing-issue", 0), false);
});

test("persistent claim store default owner id includes restart-unique entropy", () => {
  const store = new PersistentClaimStore(new MemoryCheckpointBackend());

  assert.match(store.ownerId, /^memory-checkpoint:\d+:\d+:[0-9a-f-]{36}$/);
});

test("persistent claim store skips checkpoints for unchanged eligible issue polls", async () => {
  const backend = new MemoryCheckpointBackend();
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(parseConfig(), systemClock, store);
  const issue = normalizeIssue({
    id: "persistent-eligible-noop",
    identifier: "MT-PERSIST-ELIGIBLE-NOOP",
    title: "Persistent eligible noop",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);
  assert.equal(backend.saved.length, 0);
  assert.equal(orchestrator.snapshot().claimStore.transactionsApplied, 0);
});

test("persistent claim store checkpoints eligible issue polls when block state changes", async () => {
  const backend = new MemoryCheckpointBackend();
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(
    parseConfig({ agent: { max_concurrent_agents: 1 } }),
    systemClock,
    store,
  );
  const running = normalizeIssue({
    id: "persistent-eligible-running",
    identifier: "MT-PERSIST-ELIGIBLE-RUNNING",
    title: "Persistent eligible running",
    state: { name: "Todo", type: "unstarted" },
  });
  const blocked = normalizeIssue({
    id: "persistent-eligible-blocked",
    identifier: "MT-PERSIST-ELIGIBLE-BLOCKED",
    title: "Persistent eligible blocked",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, running));
  assert.equal(backend.saved.length, 1);

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(backend.saved.length, 2);
  assert.equal(backend.saved.at(-1)?.operation, "eligible_issues");
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "global_concurrency_cap");

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(backend.saved.length, 2);
});

test("async persistent claim store skips checkpoints for unchanged eligible issue polls", async () => {
  const backend = new AsyncMemoryCheckpointBackend();
  const store = await AsyncPersistentClaimStore.create(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(parseConfig(), systemClock, store);
  const issue = normalizeIssue({
    id: "async-persistent-eligible-noop",
    identifier: "MT-ASYNC-PERSIST-ELIGIBLE-NOOP",
    title: "Async persistent eligible noop",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);
  assert.equal(backend.saved.length, 0);
  assert.equal((await orchestrator.snapshotAsync()).claimStore.transactionsApplied, 0);
});

test("persistent claim store skips checkpoints for live-only session notifications", async () => {
  const backend = new MemoryCheckpointBackend();
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(parseConfig(), systemClock, store);
  const issue = normalizeIssue({
    id: "persistent-streaming-update",
    identifier: "MT-PERSIST-STREAM",
    title: "Persistent streaming update",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  assert.equal(backend.saved.length, 1);

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "thinking" } as never,
    sessionId: "session-live",
    executorPid: "pid-live",
    timestamp: new Date("2026-01-01T00:00:05.000Z"),
  });
  assert.equal(backend.saved.length, 1);
  assert.equal(orchestrator.snapshot().running[0]?.lastAgentEvent, "session_notification");
  assert.equal(orchestrator.snapshot().running[0]?.sessionId, "session-live");

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "usage" } as never,
    usageKind: "cumulative",
    usage: { totalTokens: 7 },
  });
  assert.equal(backend.saved.length, 2);
  assert.equal(backend.saved.at(-1)?.operation, "apply_update");

  // A workspacePath carries durable state, so it must NOT take the skip-checkpoint fast path.
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "thinking" } as never,
    workspacePath: "/tmp/lorenz/MT-PERSIST-STREAM",
  });
  assert.equal(backend.saved.length, 3);
  assert.equal(backend.saved.at(-1)?.operation, "apply_update");

  // rateLimits likewise must be persisted rather than skipped.
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "thinking" } as never,
    rateLimits: { remaining: 3 },
  });
  assert.equal(backend.saved.length, 4);
  assert.equal(backend.saved.at(-1)?.operation, "apply_update");
});

test("shared persistent claim store applies live-only session notifications without reload", async () => {
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(parseConfig(), systemClock, store);
  const issue = normalizeIssue({
    id: "shared-live-streaming-update",
    identifier: "MT-SHARED-LIVE-STREAM",
    title: "Shared live streaming update",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  const transactionsBefore = backend.exclusiveTransactions;

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "thinking" } as never,
    sessionId: "session-live",
    executorPid: "pid-live",
  });

  const running = orchestrator.state.running.get(slotKey(issue.id, 0));
  assert.equal(backend.exclusiveTransactions, transactionsBefore);
  assert.equal(backend.saved.length, 1);
  assert.equal(running?.lastAgentEvent, "session_notification");
  assert.equal(running?.sessionId, "session-live");
  assert.equal(running?.executorPid, "pid-live");
});

test("async shared persistent claim store applies live-only session notifications without reload", async () => {
  const backend = new AsyncMemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const store = await AsyncPersistentClaimStore.create(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(parseConfig(), systemClock, store);
  const issue = normalizeIssue({
    id: "async-shared-live-streaming-update",
    identifier: "MT-ASYNC-SHARED-LIVE-STREAM",
    title: "Async shared live streaming update",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  const transactionsBefore = backend.exclusiveTransactions;

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionUpdate: "thinking" } as never,
    sessionId: "session-live",
    executorPid: "pid-live",
  });

  const running = orchestrator.state.running.get(slotKey(issue.id, 0));
  assert.equal(backend.exclusiveTransactions, transactionsBefore);
  assert.equal(backend.saved.length, 1);
  assert.equal(running?.lastAgentEvent, "session_notification");
  assert.equal(running?.sessionId, "session-live");
  assert.equal(running?.executorPid, "pid-live");
});

test("persistent claim store checkpoints and hydrates retry state across owners", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend();
  const settings = parseConfig({ agent: { max_retry_backoff_ms: 60_000 } });
  const issue = normalizeIssue({
    id: "persistent-retry",
    identifier: "MT-PERSIST-RETRY",
    title: "Persistent retry",
    state: { name: "Todo", type: "unstarted" },
  });

  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    hydratedAt: new Date("2026-01-01T00:00:00.000Z"),
    now: () => clock.now(),
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));
  await first.finishAsync(issue.id, 0, { remainsActive: true, error: "failed once" });

  assert.equal(backend.saved.length, 2);
  assert.equal(first.snapshot().claimStore.lastCheckpointAt, "2026-01-01T00:00:00.000Z");

  const restartClock = fakeClock(new Date("2026-01-01T00:00:05.000Z"));
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    hydratedAt: new Date("2026-01-01T00:00:05.000Z"),
    now: () => restartClock.now(),
    hydrate: {
      now: restartClock.now(),
      monotonicNowMs: restartClock.monotonicMs(),
    },
  });
  const restarted = new Orchestrator(settings, restartClock, restartedStore);
  const retry = restarted.snapshot().retrying[0];

  assert.equal(retry?.attempt, 1);
  assert.equal(retry?.error, "failed once");
  assert.equal(retry?.monotonicDeadlineMs, restartClock.monotonicMs() + 5_000);
  assert.deepEqual(restarted.snapshot().claimStore, {
    kind: "memory-checkpoint",
    ownerId: "owner-b",
    capabilities: {
      crashRecovery: true,
      sharedAcrossProcesses: false,
      retryDurability: true,
    },
    hydratedAt: "2026-01-01T00:00:05.000Z",
    transactionsApplied: 0,
    lastOperation: null,
    lastCheckpointAt: "2026-01-01T00:00:00.000Z",
  });
});

test("persistent claim store checkpoints normalized issues without opaque raw payloads", async () => {
  const backend = new MemoryCheckpointBackend();
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "persistent-sanitized-issue",
    identifier: "MT-PERSIST-SANITIZED",
    title: "Persistent sanitized issue",
    state: { name: "Todo", type: "unstarted" },
    opaquePayload: { token: "tracker-secret", revision: 1n },
  });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(settings, systemClock, store);

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "stderr",
    message: "agent-secret",
    sessionId: "session-secret",
    executorPid: "pid-secret",
  });
  const persistedIssue = backend.saved.at(-1)?.state.running[0]?.[1].issue;
  const serializedCheckpoint = JSON.stringify(backend.saved.at(-1));

  assert.equal(persistedIssue?.raw, undefined);
  assert.equal(serializedCheckpoint.includes("tracker-secret"), false);
  assert.equal(serializedCheckpoint.includes("agent-secret"), false);
  assert.equal(serializedCheckpoint.includes("session-secret"), false);
  assert.equal(serializedCheckpoint.includes("pid-secret"), false);
});

test("shared persistent claim store preserves owned live metadata across reload", async () => {
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-ephemeral-metadata",
    identifier: "MT-SHARED-EPHEMERAL",
    title: "Shared ephemeral metadata",
    state: { name: "Todo", type: "unstarted" },
  });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(settings, systemClock, store);

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "stderr",
    message: "agent-live-message",
    sessionId: "session-live",
    executorPid: "pid-live",
  });

  const checkpoint = JSON.stringify(backend.saved.at(-1));
  const running = orchestrator.snapshot().running[0];

  assert.equal(checkpoint.includes("agent-live-message"), false);
  assert.equal(checkpoint.includes("session-live"), false);
  assert.equal(checkpoint.includes("pid-live"), false);
  assert.equal(running?.lastAgentMessage, "agent-live-message");
  assert.equal(running?.sessionId, "session-live");
  assert.equal(running?.executorPid, "pid-live");
});

test("persistent claim store rolls back in-memory state when checkpoint save fails", async () => {
  const backend = new FailingSaveBackend();
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "persistent-save-failure",
    identifier: "MT-PERSIST-SAVE-FAILURE",
    title: "Persistent save failure",
    state: { name: "Todo", type: "unstarted" },
  });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(settings, systemClock, store);
  let error: unknown;

  try {
    await orchestrator.claimAsync(issue);
  } catch (caught) {
    error = caught;
  }

  assert.match(error instanceof Error ? error.message : String(error), /checkpoint failed/);
  assert.equal(orchestrator.snapshot().running.length, 0);
  assert.equal(orchestrator.snapshot().claimStore.transactionsApplied, 0);
  assert.equal(orchestrator.snapshot().claimStore.lastOperation, null);
});

test("persistent claim store rolls back in-memory state when backend commit fails", async () => {
  const backend = new FailingCommitBackend();
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "persistent-commit-failure",
    identifier: "MT-PERSIST-COMMIT-FAILURE",
    title: "Persistent commit failure",
    state: { name: "Todo", type: "unstarted" },
  });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(settings, systemClock, store);
  backend.failCommit = true;
  let error: unknown;

  try {
    await orchestrator.claimAsync(issue);
  } catch (caught) {
    error = caught;
  }

  backend.failCommit = false;
  assert.match(error instanceof Error ? error.message : String(error), /commit failed/);
  assert.equal(backend.saved.length, 0);
  assert.equal(orchestrator.snapshot().running.length, 0);
  assert.equal(orchestrator.snapshot().claimStore.transactionsApplied, 0);
  assert.equal(orchestrator.snapshot().claimStore.lastOperation, null);
  assert.equal(orchestrator.snapshot().claimStore.lastCheckpointAt, null);
});

test("persistent claim store rolls back usage delta bookkeeping when backend commit fails", async () => {
  const backend = new FailingCommitBackend();
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "persistent-usage-commit-failure",
    identifier: "MT-PERSIST-USAGE-COMMIT-FAILURE",
    title: "Persistent usage commit failure",
    state: { name: "Todo", type: "unstarted" },
  });
  const store = new PersistentClaimStore(backend, { ownerId: "owner-a" });
  const orchestrator = new Orchestrator(settings, systemClock, store);
  assert.ok(await claimEntryAsync(orchestrator, issue));
  backend.failCommit = true;
  let error: unknown;

  try {
    await orchestrator.applyUpdateAsync(issue.id, 0, {
      type: "turn_completed",
      usageKind: "delta",
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    });
  } catch (caught) {
    error = caught;
  }

  backend.failCommit = false;
  assert.match(error instanceof Error ? error.message : String(error), /commit failed/);
  let snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    secondsRunning: 0,
  });

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
  });

  snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 5,
    outputTokens: 7,
    totalTokens: 12,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 5,
    outputTokens: 7,
    totalTokens: 12,
    secondsRunning: 0,
  });
});

test("persistent claim store abandons reserved slots on hydrate and restores consumed retries", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend();
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const issue = normalizeIssue({
    id: "persistent-reservation",
    identifier: "MT-PERSIST-RESERVATION",
    title: "Persistent reservation",
    state: { name: "Todo", type: "unstarted" },
  });
  const key = slotKey(issue.id, 0);
  const consumed = {
    issueId: issue.id,
    identifier: issue.identifier,
    issueUrl: null,
    attempt: 2,
    monotonicDeadlineMs: clock.monotonicMs() - 1,
    dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "worker-a",
    workspacePath: "/tmp/lorenz/MT-PERSIST-RESERVATION",
    error: "previous run failed",
  };

  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate: {
      now: clock.now(),
      monotonicNowMs: clock.monotonicMs(),
    },
  });
  const first = new Orchestrator(settings, clock, firstStore, probe);
  first.state.retryAttempts.set(key, consumed);

  const reservation = await claimReservation(first, issue);
  assert.ok(reservation);
  assert.equal(first.snapshot().reserving.length, 1);
  assert.equal(first.snapshot().retrying.length, 0);

  const restartClock = fakeClock(new Date("2026-01-01T00:00:05.000Z"));
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => restartClock.now(),
    hydrate: {
      now: restartClock.now(),
      monotonicNowMs: restartClock.monotonicMs(),
    },
  });
  const restarted = new Orchestrator(settings, restartClock, restartedStore, probe);
  const retry = restarted.snapshot().retrying[0];

  assert.equal(restarted.state.reserved.size, 0);
  assert.equal(restarted.state.claimed.has(key), false);
  assert.equal(retry?.attempt, 2);
  assert.equal(retry?.workerHost, "worker-a");
  assert.equal(retry?.monotonicDeadlineMs, restartClock.monotonicMs());
  assert.equal(await restarted.bindReservationAsync(reservation!, "late-worker"), null);
});

test("persistent claim store abandons running claims on non-shared hydrate", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend();
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "persistent-running",
    identifier: "MT-PERSIST-RUNNING",
    title: "Persistent running",
    state: { name: "Todo", type: "unstarted" },
  });

  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));
  assert.equal(first.snapshot().running.length, 1);

  const restartClock = fakeClock(new Date("2026-01-01T00:00:05.000Z"));
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => restartClock.now(),
    hydrate: {
      now: restartClock.now(),
      monotonicNowMs: restartClock.monotonicMs(),
    },
  });
  const restarted = new Orchestrator(settings, restartClock, restartedStore);

  assert.equal(restarted.snapshot().running.length, 0);
  assert.equal(restarted.state.claimed.has(slotKey(issue.id, 0)), false);
  assert.ok(await claimEntryAsync(restarted, issue));
});

test("persistent claim store restores retry metadata from abandoned running claims", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend();
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
  });
  const issue = normalizeIssue({
    id: "persistent-running-retry",
    identifier: "MT-PERSIST-RUNNING-RETRY",
    title: "Persistent running retry",
    state: { name: "Todo", type: "unstarted" },
    url: "https://tracker.example/MT-PERSIST-RUNNING-RETRY",
  });
  const key = slotKey(issue.id, 0);
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    monotonicNow: () => clock.monotonicMs(),
    hydrate: {
      now: clock.now(),
      monotonicNowMs: clock.monotonicMs(),
    },
  });
  const first = new Orchestrator(settings, clock, firstStore);
  first.state.retryAttempts.set(key, {
    issueId: issue.id,
    identifier: issue.identifier,
    issueUrl: issue.url ?? null,
    attempt: 2,
    monotonicDeadlineMs: clock.monotonicMs() - 1,
    dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "worker-a",
    workspacePath: "/tmp/lorenz/MT-PERSIST-RUNNING-RETRY",
    error: "previous run failed",
  });
  firstStore.flush();
  assert.equal((await claimEntryAsync(first, issue))?.retryAttempt, 2);
  await first.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    workspacePath: "/tmp/lorenz/MT-PERSIST-RUNNING-RETRY",
  });

  const restartClock = fakeClock(new Date("2026-01-01T00:00:05.000Z"));
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => restartClock.now(),
    monotonicNow: () => restartClock.monotonicMs(),
    hydrate: {
      now: restartClock.now(),
      monotonicNowMs: restartClock.monotonicMs(),
    },
  });
  const restarted = new Orchestrator(settings, restartClock, restartedStore);
  const retry = restarted.snapshot().retrying[0];

  assert.equal(restarted.snapshot().running.length, 0);
  assert.equal(restarted.state.claimed.has(key), false);
  assert.equal(retry?.attempt, 2);
  assert.equal(retry?.workerHost, "worker-a");
  assert.equal(retry?.workspacePath, "/tmp/lorenz/MT-PERSIST-RUNNING-RETRY");
  assert.equal(retry?.issueUrl, issue.url);
  assert.equal(retry?.monotonicDeadlineMs, restartClock.monotonicMs());
});

test("shared persistent claim store reloads under an exclusive backend transaction", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig({ agent: { max_concurrent_agents: 1 } });
  const issue = normalizeIssue({
    id: "shared-persistent-claim",
    identifier: "MT-SHARED-PERSISTENT",
    title: "Shared persistent claim",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  const second = new Orchestrator(settings, clock, secondStore);

  assert.ok(await claimEntryAsync(first, issue));
  assert.equal(second.snapshot().running.length, 1);
  assert.equal(await claimEntryAsync(second, issue), null);
  assert.equal(second.state.running.size, 1);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), true);
  assert.ok(backend.exclusiveTransactions >= 3);
});

test("async persistent claim store reloads under an exclusive backend transaction", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new AsyncMemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig({ agent: { max_concurrent_agents: 1 } });
  const issue = normalizeIssue({
    id: "async-shared-persistent-claim",
    identifier: "MT-ASYNC-SHARED",
    title: "Async shared persistent claim",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = await AsyncPersistentClaimStore.create(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = await AsyncPersistentClaimStore.create(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  const second = new Orchestrator(settings, clock, secondStore);

  assert.ok(await claimEntryAsync(first, issue));
  assert.equal((await second.snapshotAsync()).running.length, 1);
  assert.equal(await claimEntryAsync(second, issue), null);
  assert.equal(second.state.running.size, 1);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), true);
  assert.ok(backend.exclusiveTransactions >= 3);
});

test("turso claim store hydrates retry state across restart", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({ agent: { max_retry_backoff_ms: 60_000 } });
  const issue = normalizeIssue({
    id: "turso-persistent-retry",
    identifier: "MT-TURSO-RETRY",
    title: "Turso persistent retry",
    state: { name: "Todo", type: "unstarted" },
  });
  const root = await tempDir("lorenz-turso-claim-store");
  const dbPath = path.join(root, "claims.db");
  const backend = await TursoClaimStoreBackend.open(dbPath);
  const firstStore = await AsyncPersistentClaimStore.create(backend, {
    ownerId: "owner-a",
    hydratedAt: new Date("2026-01-01T00:00:00.000Z"),
    now: () => clock.now(),
  });

  try {
    const first = new Orchestrator(settings, clock, firstStore);
    assert.ok(await claimEntryAsync(first, issue));
    await first.finishAsync(issue.id, 0, { remainsActive: true, error: "failed once" });
    assert.equal((await first.snapshotAsync()).claimStore.kind, "turso");
  } finally {
    await firstStore.close();
  }

  const restartClock = fakeClock(new Date("2026-01-01T00:00:05.000Z"));
  const restartedBackend = await TursoClaimStoreBackend.open(dbPath);
  const restartedStore = await AsyncPersistentClaimStore.create(restartedBackend, {
    ownerId: "owner-b",
    hydratedAt: new Date("2026-01-01T00:00:05.000Z"),
    now: () => restartClock.now(),
    hydrate: {
      now: restartClock.now(),
      monotonicNowMs: restartClock.monotonicMs(),
    },
  });

  try {
    const restarted = new Orchestrator(settings, restartClock, restartedStore);
    const snapshot = await restarted.snapshotAsync();
    const retry = snapshot.retrying[0];

    assert.equal(retry?.attempt, 1);
    assert.equal(retry?.error, "failed once");
    assert.equal(retry?.monotonicDeadlineMs, restartClock.monotonicMs() + 5_000);
    assert.deepEqual(snapshot.claimStore, {
      kind: "turso",
      ownerId: "owner-b",
      capabilities: {
        crashRecovery: true,
        sharedAcrossProcesses: true,
        retryDurability: true,
      },
      hydratedAt: "2026-01-01T00:00:05.000Z",
      transactionsApplied: 0,
      lastOperation: null,
      lastCheckpointAt: "2026-01-01T00:00:00.000Z",
    });
  } finally {
    await restartedStore.close();
  }
});

test("SQLite claim store records and validates its schema version", async () => {
  const root = await tempDir("lorenz-sqlite-schema");
  const dbPath = path.join(root, "claims.db");
  const backend = new SqliteClaimStoreBackend(dbPath);
  backend.close();

  const db = new Database(dbPath);
  try {
    const row = db
      .prepare("SELECT value FROM claim_store_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    assert.equal(row?.value, String(SQLITE_CLAIM_STORE_SCHEMA_VERSION));
  } finally {
    db.close();
  }

  const reopened = new SqliteClaimStoreBackend(dbPath);
  reopened.close();
  assert.equal(TURSO_CLAIM_STORE_SCHEMA_VERSION, SQLITE_CLAIM_STORE_SCHEMA_VERSION);
});

test("SQLite claim store creates private database files", async () => {
  if (process.platform === "win32") return;
  const root = await tempDir("lorenz-sqlite-private");
  const dbPath = path.join(root, "claim-store", "claims.db");
  const backend = new SqliteClaimStoreBackend(dbPath);
  try {
    assert.deepEqual(await claimStoreFileModes(dbPath, ["-wal", "-shm"]), {
      [path.dirname(dbPath)]: 0o700,
      [dbPath]: 0o600,
      [`${dbPath}-wal`]: 0o600,
      [`${dbPath}-shm`]: 0o600,
    });
  } finally {
    backend.close();
  }
});

test("SQLite claim store preserves existing parent directory mode", async () => {
  if (process.platform === "win32") return;
  const root = await tempDir("lorenz-sqlite-existing-parent");
  await chmod(root, 0o755);
  const dbPath = path.join(root, "claims.db");
  const backend = new SqliteClaimStoreBackend(dbPath);
  try {
    assert.equal(await fileMode(root), 0o755);
    assert.equal(await fileMode(dbPath), 0o600);
  } finally {
    backend.close();
  }
});

test("Turso claim store rejects unsupported schema versions", async () => {
  const root = await tempDir("lorenz-turso-schema-version");
  const dbPath = path.join(root, "claims.db");
  const backend = await TursoClaimStoreBackend.open(dbPath);
  await backend.close();

  const db = await import("@tursodatabase/database");
  const connection = await db.connect(dbPath, { timeout: 5000 });
  try {
    await connection.run(
      "UPDATE claim_store_meta SET value = ? WHERE key = 'schema_version'",
      "999",
    );
  } finally {
    await connection.close();
  }

  await assert.rejects(
    () => TursoClaimStoreBackend.open(dbPath),
    /unsupported_claim_store_schema_version/,
  );
});

test("Turso claim store creates private database files", async () => {
  if (process.platform === "win32") return;
  const root = await tempDir("lorenz-turso-private");
  const dbPath = path.join(root, "claim-store", "claims.db");
  const backend = await TursoClaimStoreBackend.open(dbPath);
  try {
    assert.deepEqual(await claimStoreFileModes(dbPath, ["-wal"]), {
      [path.dirname(dbPath)]: 0o700,
      [dbPath]: 0o600,
      [`${dbPath}-wal`]: 0o600,
    });
  } finally {
    await backend.close();
  }
});

test("Turso claim store serializes concurrent transactions on one backend", async () => {
  const root = await tempDir("lorenz-turso-transaction-queue");
  const dbPath = path.join(root, "claims.db");
  const backend = await TursoClaimStoreBackend.open(dbPath);
  const order: string[] = [];
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  const firstCanFinish = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  try {
    const first = backend.withExclusiveTransaction(async () => {
      order.push("first-start");
      markFirstStarted();
      await firstCanFinish;
      await backend.withExclusiveTransaction(async () => {
        order.push("first-nested");
      });
      order.push("first-end");
    });
    await firstStarted;

    const second = backend.withExclusiveTransaction(async () => {
      order.push("second-start");
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(order, ["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-nested", "first-end", "second-start"]);
  } finally {
    await backend.close();
  }
});

async function fileMode(filePath: string): Promise<number> {
  return (await stat(filePath)).mode & 0o777;
}

async function claimStoreFileModes(
  dbPath: string,
  sidecars: string[],
): Promise<Record<string, number>> {
  const modes: Record<string, number> = {
    [path.dirname(dbPath)]: await fileMode(path.dirname(dbPath)),
    [dbPath]: await fileMode(dbPath),
  };
  for (const suffix of sidecars) {
    modes[`${dbPath}${suffix}`] = await fileMode(`${dbPath}${suffix}`);
  }
  return modes;
}

test("Turso claim store serializes concurrent claims for the same slot", async () => {
  const root = await tempDir("lorenz-turso-concurrent-claim");
  const dbPath = path.join(root, "claims.db");
  const firstBackend = await TursoClaimStoreBackend.open(dbPath);
  const secondBackend = await TursoClaimStoreBackend.open(dbPath);
  const firstStore = await AsyncPersistentClaimStore.create(firstBackend, { ownerId: "owner-a" });
  const secondStore = await AsyncPersistentClaimStore.create(secondBackend, { ownerId: "owner-b" });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "turso-concurrent-claim",
    identifier: "MT-TURSO-CONCURRENT",
    title: "Concurrent claim",
    state: { name: "Todo", type: "unstarted" },
  });
  const first = new Orchestrator(settings, systemClock, firstStore);
  const second = new Orchestrator(settings, systemClock, secondStore);

  try {
    const [firstClaim, secondClaim] = await Promise.all([
      claimEntryAsync(first, issue),
      claimEntryAsync(second, issue),
    ]);
    assert.equal([firstClaim, secondClaim].filter(Boolean).length, 1);
    assert.equal((await first.snapshotAsync()).running.length, 1);
    assert.equal((await second.snapshotAsync()).running.length, 1);
  } finally {
    await firstStore.close();
    await secondStore.close();
  }
});

test("shared persistent claim store flush preserves newer backend state", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig({ agent: { max_concurrent_agents: 2 } });
  const firstIssue = normalizeIssue({
    id: "shared-flush-first",
    identifier: "MT-SHARED-FLUSH-1",
    title: "Shared flush first",
    state: { name: "Todo", type: "unstarted" },
  });
  const secondIssue = normalizeIssue({
    id: "shared-flush-second",
    identifier: "MT-SHARED-FLUSH-2",
    title: "Shared flush second",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  const second = new Orchestrator(settings, clock, secondStore);

  assert.ok(await claimEntryAsync(first, firstIssue));
  assert.ok(await claimEntryAsync(second, secondIssue));
  assert.equal(first.state.running.size, 1);

  firstStore.flush();
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-c",
    now: () => clock.now(),
    hydrate,
  });
  const restarted = new Orchestrator(settings, clock, restartedStore);

  assert.deepEqual(
    restarted
      .snapshot()
      .running.map((entry) => entry.issue.id)
      .sort(),
    [firstIssue.id, secondIssue.id],
  );
});

test("shared persistent claim store prevents non-owner finish", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-owner-finish",
    identifier: "MT-SHARED-OWNER-FINISH",
    title: "Shared owner finish",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  const second = new Orchestrator(settings, clock, secondStore);

  assert.ok(await claimEntryAsync(first, issue));
  assert.equal(second.snapshot().running.length, 1);
  assert.equal(await second.ownsClaimAsync(issue.id, 0), false);

  await second.finishAsync(issue.id, 0, {
    remainsActive: true,
    error: "non-owner attempted finish",
  });

  assert.equal(second.snapshot().running.length, 1);
  assert.equal(second.snapshot().retrying.length, 0);
  assert.equal(first.snapshot().running.length, 1);
  await first.finishAsync(issue.id, 0, { remainsActive: true, error: "owner finished" });
  assert.equal(first.snapshot().running.length, 0);
  assert.equal(first.snapshot().retrying.length, 1);
});

test("shared persistent claim store recovers stale owner running claims", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-stale-owner",
    identifier: "MT-SHARED-STALE-OWNER",
    title: "Shared stale owner",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));
  assert.equal(first.snapshot().running.length, 1);

  clock.advance(60_001);
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const restarted = new Orchestrator(settings, clock, restartedStore);

  assert.equal(backend.saved.at(-1)?.operation, "recover_stale_owners");
  assert.equal(restarted.snapshot().running.length, 0);
  assert.equal(restarted.state.claimed.has(slotKey(issue.id, 0)), false);
  assert.ok(await claimEntryAsync(restarted, issue));
});

test("shared persistent eligible no-op preserves stale-owner recovery", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new TransactionalMemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-noop-recovery",
    identifier: "MT-SHARED-NOOP-RECOVERY",
    title: "Shared noop recovery",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));

  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const second = new Orchestrator(settings, clock, secondStore);
  assert.equal(second.snapshot().running.length, 1);

  clock.advance(60_001);
  assert.equal((await second.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);

  assert.equal(backend.saved.at(-1)?.operation, "recover_stale_owners");
  assert.equal(second.snapshot().running.length, 0);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), false);
});

test("async shared persistent eligible no-op preserves stale-owner recovery", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new AsyncTransactionalMemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "async-shared-noop-recovery",
    identifier: "MT-ASYNC-SHARED-NOOP-RECOVERY",
    title: "Async shared noop recovery",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = await AsyncPersistentClaimStore.create(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));

  const secondStore = await AsyncPersistentClaimStore.create(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const second = new Orchestrator(settings, clock, secondStore);
  assert.equal((await second.snapshotAsync()).running.length, 1);

  clock.advance(60_001);
  assert.equal((await second.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);

  assert.equal(backend.saved.at(-1)?.operation, "recover_stale_owners");
  assert.equal((await second.snapshotAsync()).running.length, 0);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), false);
});

test("shared persistent claim store recovers retry metadata from stale running claims", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
  });
  const issue = normalizeIssue({
    id: "shared-stale-retry-owner",
    identifier: "MT-SHARED-STALE-RETRY",
    title: "Shared stale retry owner",
    state: { name: "Todo", type: "unstarted" },
    url: "https://tracker.example/MT-SHARED-STALE-RETRY",
  });
  const key = slotKey(issue.id, 0);
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    monotonicNow: () => clock.monotonicMs(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  firstStore.transaction("apply_update", (state) => {
    state.retryAttempts.set(key, {
      issueId: issue.id,
      identifier: issue.identifier,
      issueUrl: issue.url ?? null,
      attempt: 2,
      monotonicDeadlineMs: clock.monotonicMs() - 1,
      dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
      slotIndex: 0,
      workerHost: "worker-a",
      workspacePath: "/tmp/lorenz/MT-SHARED-STALE-RETRY",
      error: "previous run failed",
    });
  });
  const running = await claimEntryAsync(first, issue);
  assert.equal(running?.retryAttempt, 2);
  assert.equal(first.state.retryAttempts.has(key), false);
  await first.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    workspacePath: "/tmp/lorenz/MT-SHARED-STALE-RETRY",
  });

  clock.advance(60_001);
  const restartedStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    monotonicNow: () => clock.monotonicMs(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const restarted = new Orchestrator(settings, clock, restartedStore);
  const retry = restarted.snapshot().retrying[0];

  assert.equal(backend.saved.at(-1)?.operation, "recover_stale_owners");
  assert.equal(restarted.snapshot().running.length, 0);
  assert.equal(restarted.state.claimed.has(key), false);
  assert.equal(retry?.attempt, 2);
  assert.equal(retry?.workerHost, "worker-a");
  assert.equal(retry?.workspacePath, "/tmp/lorenz/MT-SHARED-STALE-RETRY");
  assert.equal(retry?.issueUrl, issue.url);
  assert.equal(retry?.monotonicDeadlineMs, clock.monotonicMs());
});

test("shared persistent claim store keeps live owner claims after lease heartbeat", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-live-owner",
    identifier: "MT-SHARED-LIVE-OWNER",
    title: "Shared live owner",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  assert.ok(await claimEntryAsync(first, issue));
  assert.equal(first.snapshot().running.length, 1);

  clock.advance(60_001);
  await first.heartbeatClaimOwnerAsync();
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
    ownerLeaseStaleMs: 60_000,
  });
  const second = new Orchestrator(settings, clock, secondStore);

  assert.notEqual(backend.saved.at(-1)?.operation, "recover_stale_owners");
  assert.equal(second.snapshot().running.length, 1);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), true);
  assert.equal(await claimEntryAsync(second, issue), null);
});

test("shared persistent claim store checkpoints abandoned running claims", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const issue = normalizeIssue({
    id: "shared-abandon-owner",
    identifier: "MT-SHARED-ABANDON",
    title: "Shared abandon owner",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  const second = new Orchestrator(settings, clock, secondStore);

  assert.ok(await claimEntryAsync(first, issue));
  await first.abandonClaimAsync(issue.id, 0);

  assert.equal(backend.saved.at(-1)?.operation, "abandon_claim");
  assert.equal(second.snapshot().running.length, 0);
  assert.equal(second.state.claimed.has(slotKey(issue.id, 0)), false);
  assert.ok(await claimEntryAsync(second, issue));
});

test("shared persistent claim store restores retry metadata from abandoned running retries", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
  });
  const issue = normalizeIssue({
    id: "shared-abandon-retry",
    identifier: "MT-SHARED-ABANDON-RETRY",
    title: "Shared abandon retry",
    state: { name: "Todo", type: "unstarted" },
    url: "https://tracker.example/MT-SHARED-ABANDON-RETRY",
  });
  const key = slotKey(issue.id, 0);
  const workspacePath = "/tmp/lorenz/MT-SHARED-ABANDON-RETRY";
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    monotonicNow: () => clock.monotonicMs(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    monotonicNow: () => clock.monotonicMs(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore);
  firstStore.transaction("apply_update", (state) => {
    state.retryAttempts.set(key, {
      issueId: issue.id,
      identifier: issue.identifier,
      issueUrl: issue.url ?? null,
      attempt: 2,
      monotonicDeadlineMs: clock.monotonicMs() - 1,
      dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
      slotIndex: 0,
      workerHost: "worker-a",
      workspacePath,
      error: "previous run failed",
    });
  });
  const running = await claimEntryAsync(first, issue);
  assert.equal(running?.retryAttempt, 2);
  assert.equal(first.state.retryAttempts.has(key), false);
  await first.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    workspacePath,
  });

  await first.abandonClaimAsync(issue.id, 0);

  const second = new Orchestrator(settings, clock, secondStore);
  const retry = second.snapshot().retrying[0];
  assert.equal(backend.saved.at(-1)?.operation, "abandon_claim");
  assert.equal(retry?.attempt, 2);
  assert.equal(retry?.workerHost, "worker-a");
  assert.equal(retry?.workspacePath, workspacePath);
  assert.equal(retry?.issueUrl, issue.url);
  assert.equal(retry?.monotonicDeadlineMs, clock.monotonicMs());
  assert.equal((await claimEntryAsync(second, issue))?.retryAttempt, 2);
});

test("shared persistent reservations reject late binds from another owner", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const backend = new MemoryCheckpointBackend({ sharedAcrossProcesses: true });
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const issue = normalizeIssue({
    id: "shared-reservation-token",
    identifier: "MT-SHARED-RESERVATION",
    title: "Shared reservation token",
    state: { name: "Todo", type: "unstarted" },
  });
  const hydrate = () => ({
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  const firstStore = new PersistentClaimStore(backend, {
    ownerId: "owner-a",
    now: () => clock.now(),
    hydrate,
  });
  const secondStore = new PersistentClaimStore(backend, {
    ownerId: "owner-b",
    now: () => clock.now(),
    hydrate,
  });
  const first = new Orchestrator(settings, clock, firstStore, probe);
  const second = new Orchestrator(settings, clock, secondStore, probe);

  const firstReservation = await claimReservation(first, issue);
  assert.ok(firstReservation);
  await first.cancelReservationAsync(firstReservation!);
  const secondReservation = await claimReservation(second, issue);
  assert.ok(secondReservation);
  assert.notEqual(firstReservation?.token, secondReservation?.token);

  assert.equal(await first.bindReservationAsync(firstReservation!, "late-worker"), null);
  assert.equal(second.snapshot().reserving.length, 1);
  assert.equal(
    (await second.bindReservationAsync(secondReservation!, "fresh-worker"))?.workerHost,
    "fresh-worker",
  );
});

test("orchestrator claims ensemble slots independently and snapshots backend-neutral fields", async () => {
  const settings = parseConfig({
    agent: { ensemble_size: 2 },
    status_overrides: { Todo: { agent: { kind: "claude" } } },
  });
  const orchestrator = new Orchestrator(settings);
  const issue = normalizeIssue({
    id: "i1",
    identifier: "MT-1",
    title: "Title",
    state: { name: "Todo", type: "unstarted" },
  });

  const first = await claimEntryAsync(orchestrator, issue);
  const second = await claimEntryAsync(orchestrator, issue);
  const third = await claimEntryAsync(orchestrator, issue);

  assert.equal(first?.slotIndex, 0);
  assert.equal(second?.slotIndex, 1);
  assert.equal(third, null);
  assert.equal(first?.agentKind, "claude");

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    sessionId: "session-1",
    executorPid: "123",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });

  const snapshot = orchestrator.snapshot();
  assert.equal(snapshot.running[0]?.sessionId, "session-1");
  assert.equal(snapshot.running[0]?.executorPid, "123");
  assert.equal(snapshot.usageTotals.totalTokens, 15);

  await orchestrator.finishAsync(issue.id, 0, { remainsActive: true });
  assert.equal(orchestrator.snapshot().retrying[0]?.attempt, 1);
});

test("orchestrator claim resolves an agents key route over the per-state override", async () => {
  const settings = parseConfig({
    status_overrides: { Todo: { agent: { kind: "claude" } } },
    agents: { pi: { bridge_command: "pi-acp" } },
  });
  const orchestrator = new Orchestrator(settings);
  const routed = normalizeIssue({
    id: "route-agent-issue",
    identifier: "MT-ROUTE-AGENT",
    title: "Route selects the agent",
    state: { name: "Todo", type: "unstarted" },
    labels: [{ name: "Lorenz:Pi" }],
  });
  const unrouted = normalizeIssue({
    id: "route-agent-default",
    identifier: "MT-ROUTE-AGENT-DEFAULT",
    title: "State override applies without a mapped route",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.equal((await claimEntryAsync(orchestrator, routed))?.agentKind, "pi");
  assert.equal((await claimEntryAsync(orchestrator, unrouted))?.agentKind, "claude");
});

test("orchestrator claim applies no route override when agent routes conflict", async () => {
  const settings = parseConfig();
  const orchestrator = new Orchestrator(settings);
  const conflicted = normalizeIssue({
    id: "route-agent-conflict",
    identifier: "MT-ROUTE-AGENT-CONFLICT",
    title: "Ambiguity never guesses",
    state: { name: "Todo", type: "unstarted" },
    labels: [{ name: "Lorenz:Claude" }, { name: "Lorenz:Codex" }],
  });

  assert.equal((await claimEntryAsync(orchestrator, conflicted))?.agentKind, "codex");
});

test("orchestrator preserves pending ensemble retries per slot", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({
    agent: { ensemble_size: 2, max_retry_backoff_ms: 60_000 },
    worker: { ssh_hosts: ["worker-a", "worker-b"], max_concurrent_agents_per_host: 2 },
  });
  const orchestrator = new Orchestrator(settings, clock);
  const issue = normalizeIssue({
    id: "ensemble-retry-collision",
    identifier: "MT-ENSEMBLE-RETRY-COLLISION",
    title: "Retry collision",
    state: { name: "Todo", type: "unstarted" },
  });

  const first = await claimEntryAsync(orchestrator, issue);
  const second = await claimEntryAsync(orchestrator, issue);
  assert.equal(first?.slotIndex, 0);
  assert.equal(second?.slotIndex, 1);

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    workspacePath: "/work/slot-0",
  });
  await orchestrator.applyUpdateAsync(issue.id, 1, {
    type: "turn_completed",
    workspacePath: "/work/slot-1",
  });

  await orchestrator.finishAsync(issue.id, 0, { remainsActive: true, error: "slot 0 failed" });
  await orchestrator.finishAsync(issue.id, 1, { remainsActive: true, error: "slot 1 failed" });

  const pending = orchestrator
    .snapshot()
    .retrying.toSorted((left, right) => (left.slotIndex ?? -1) - (right.slotIndex ?? -1));
  assert.equal(pending.length, 2);
  assert.equal(pending[0]?.slotIndex, 0);
  assert.equal(pending[0]?.workerHost, first?.workerHost);
  assert.equal(pending[0]?.workspacePath, "/work/slot-0");
  assert.equal(pending[0]?.error, "slot 0 failed");
  assert.equal(pending[1]?.slotIndex, 1);
  assert.equal(pending[1]?.workerHost, second?.workerHost);
  assert.equal(pending[1]?.workspacePath, "/work/slot-1");
  assert.equal(pending[1]?.error, "slot 1 failed");

  clock.advance(10_000);
  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);

  const retryFirst = await claimEntryAsync(orchestrator, issue);
  assert.equal(retryFirst?.slotIndex, 0);
  assert.equal(retryFirst?.retryAttempt, 1);
  assert.equal(retryFirst?.workerHost, first?.workerHost);
  const remaining = orchestrator.snapshot().retrying;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.slotIndex, 1);
  assert.equal(remaining[0]?.workspacePath, "/work/slot-1");

  const retrySecond = await claimEntryAsync(orchestrator, issue);
  assert.equal(retrySecond?.slotIndex, 1);
  assert.equal(retrySecond?.retryAttempt, 1);
  assert.equal(retrySecond?.workerHost, second?.workerHost);
  assert.equal(orchestrator.snapshot().retrying.length, 0);
});

test("refreshRunningIssueAsync updates the tracker state of all slots for a running issue", async () => {
  const orchestrator = new Orchestrator(parseConfig({ agent: { ensemble_size: 2 } }));
  const issue = normalizeIssue({
    id: "i1",
    identifier: "MT-1",
    title: "Title",
    state: { name: "Todo", type: "unstarted" },
  });
  assert.ok(await claimEntryAsync(orchestrator, issue));
  assert.ok(await claimEntryAsync(orchestrator, issue));
  assert.equal(orchestrator.snapshot().running[0]?.issue.state, "Todo");
  assert.equal(orchestrator.snapshot().running[1]?.issue.state, "Todo");

  await orchestrator.refreshRunningIssueAsync({
    ...issue,
    state: "In Progress",
    stateType: "started",
  });

  assert.equal(orchestrator.snapshot().running[0]?.issue.state, "In Progress");
  assert.equal(orchestrator.snapshot().running[1]?.issue.state, "In Progress");
});

test("orchestrator keeps per-entry usage totals monotonic across runner corrections", async () => {
  const orchestrator = new Orchestrator(parseConfig());
  const issue = normalizeIssue({
    id: "usage-non-monotonic",
    identifier: "MT-USAGE",
    title: "Usage",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "usage",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "usage",
    usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
  });

  const snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    secondsRunning: 0,
  });
});

test("orchestrator accumulates per-turn usage deltas for dashboard snapshots", async () => {
  const orchestrator = new Orchestrator(parseConfig());
  const issue = normalizeIssue({
    id: "usage-deltas",
    identifier: "MT-USAGE-DELTAS",
    title: "Usage deltas",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
  });

  const snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 300,
    outputTokens: 150,
    totalTokens: 450,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 300,
    outputTokens: 150,
    totalTokens: 450,
    secondsRunning: 0,
  });
});

test("orchestrator does not double count streamed cumulative usage before final turn deltas", async () => {
  const orchestrator = new Orchestrator(parseConfig());
  const issue = normalizeIssue({
    id: "usage-mixed",
    identifier: "MT-USAGE-MIXED",
    title: "Usage mixed",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    usageKind: "cumulative",
    usage: { totalTokens: 150 },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    usageKind: "cumulative",
    usage: { totalTokens: 450 },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
  });

  const snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 300,
    outputTokens: 150,
    totalTokens: 450,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 300,
    outputTokens: 150,
    totalTokens: 450,
    secondsRunning: 0,
  });
});

test("orchestrator does not double-count ACP usage updates when turn completion repeats the same total", async () => {
  const orchestrator = new Orchestrator(parseConfig());
  const issue = normalizeIssue({
    id: "usage-acp",
    identifier: "MT-ACP-USAGE",
    title: "ACP usage",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    usageKind: "cumulative",
    usage: { totalTokens: 5 },
  });

  let snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 5,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 5,
    secondsRunning: 0,
  });

  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    usageKind: "delta",
    usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
  });

  snapshot = orchestrator.snapshot();
  assert.deepEqual(snapshot.running[0]?.usageTotals, {
    inputTokens: 2,
    outputTokens: 3,
    totalTokens: 5,
    secondsRunning: 0,
  });
  assert.deepEqual(snapshot.usageTotals, {
    inputTokens: 2,
    outputTokens: 3,
    totalTokens: 5,
    secondsRunning: 0,
  });
});

test("orchestrator counts ACP tool-call starts without counting tool updates", async () => {
  const orchestrator = new Orchestrator(parseConfig());
  const issue = normalizeIssue({
    id: "tool-count",
    identifier: "MT-TOOLS",
    title: "Tool count",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionId: "session-tools", update: { sessionUpdate: "tool_call" } },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionId: "session-tools", update: { sessionUpdate: "tool_call_update" } },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionId: "session-tools", update: { sessionUpdate: "agent_message_chunk" } },
  });
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "session_notification",
    message: { sessionId: "session-tools", update: { sessionUpdate: "tool_call" } },
  });

  assert.equal(orchestrator.snapshot().running[0]?.toolCallCount, 2);
});

test("orchestrator assigns SSH worker hosts by least loaded capacity", async () => {
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a:2200", "worker-b:2200"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 2 },
  });
  const orchestrator = new Orchestrator(settings);
  const firstIssue = normalizeIssue({
    id: "i1",
    identifier: "MT-1",
    title: "One",
    state: { name: "Todo", type: "unstarted" },
  });
  const secondIssue = normalizeIssue({
    id: "i2",
    identifier: "MT-2",
    title: "Two",
    state: { name: "Todo", type: "unstarted" },
  });
  const thirdIssue = normalizeIssue({
    id: "i3",
    identifier: "MT-3",
    title: "Three",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.equal((await claimEntryAsync(orchestrator, firstIssue))?.workerHost, "worker-a:2200");
  assert.equal((await claimEntryAsync(orchestrator, secondIssue))?.workerHost, "worker-b:2200");
  assert.equal(await claimEntryAsync(orchestrator, thirdIssue), null);

  await orchestrator.finishAsync(firstIssue.id, 0, { remainsActive: false });
  assert.equal((await claimEntryAsync(orchestrator, thirdIssue))?.workerHost, "worker-a:2200");
});

test("orchestrator retries on the previous worker host while it has capacity", async () => {
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a", "worker-b"], max_concurrent_agents_per_host: 2 },
    agent: { max_concurrent_agents: 4 },
  });
  const orchestrator = new Orchestrator(settings);
  const runningIssue = normalizeIssue({
    id: "running",
    identifier: "MT-RUNNING",
    title: "Running",
    state: { name: "Todo", type: "unstarted" },
  });
  const retryIssue = normalizeIssue({
    id: "retry-sticky-host",
    identifier: "MT-RETRY-STICKY",
    title: "Retry sticky host",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.equal((await claimEntryAsync(orchestrator, runningIssue))?.workerHost, "worker-a");
  orchestrator.state.retryAttempts.set(slotKey(retryIssue.id, 0), {
    issueId: retryIssue.id,
    identifier: retryIssue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "worker-a",
    workspacePath: "/work/worker-a/MT-RETRY-STICKY",
    error: "agent exited",
  });

  const retryClaim = await claimEntryAsync(orchestrator, retryIssue);

  assert.equal(retryClaim?.workerHost, "worker-a");
  assert.equal(retryClaim?.retryAttempt, 1);
});

test("config reload that adds worker pools leaves running workspaces in place", async () => {
  // Mirrors runtime.reloadWorkflowIfConfigured, which swaps orchestrator.settings in place.
  const orchestrator = new Orchestrator(
    parseConfig({
      worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
      agent: { max_concurrent_agents: 4 },
    }),
  );
  const issue = normalizeIssue({
    id: "i1",
    identifier: "MT-1",
    title: "One",
    state: "Todo",
    stateType: "unstarted",
  });

  const claimed = await claimEntryAsync(orchestrator, issue);
  assert.equal(claimed?.workerHost, "worker-a");
  await orchestrator.applyUpdateAsync(issue.id, 0, {
    type: "turn_completed",
    sessionId: "session-1",
    workspacePath: "/work/worker-a/MT-1",
  });

  orchestrator.settings = parseConfig({
    worker: { ssh_hosts: ["worker-a", "worker-b"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 4 },
  });

  const running = orchestrator.snapshot().running;
  assert.equal(running.length, 1);
  // Same entry instance: not recreated, and still pinned to its original host/workspace.
  assert.equal(running[0], claimed);
  assert.equal(running[0]?.workerHost, "worker-a");
  assert.equal(running[0]?.workspacePath, "/work/worker-a/MT-1");
  assert.equal(running[0]?.sessionId, "session-1");

  // The newly added pool only takes future dispatches; the existing run stays put.
  const secondIssue = normalizeIssue({
    id: "i2",
    identifier: "MT-2",
    title: "Two",
    state: "Todo",
    stateType: "unstarted",
  });
  assert.equal((await claimEntryAsync(orchestrator, secondIssue))?.workerHost, "worker-b");
  assert.equal(orchestrator.snapshot().running[0]?.workerHost, "worker-a");
});

test("config reload that removes a worker pool keeps its running workspace until completion", async () => {
  const orchestrator = new Orchestrator(
    parseConfig({
      worker: { ssh_hosts: ["worker-a", "worker-b"], max_concurrent_agents_per_host: 1 },
      agent: { max_concurrent_agents: 4 },
    }),
  );
  const first = normalizeIssue({
    id: "i1",
    identifier: "MT-1",
    title: "One",
    state: "Todo",
    stateType: "unstarted",
  });
  const second = normalizeIssue({
    id: "i2",
    identifier: "MT-2",
    title: "Two",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.equal((await claimEntryAsync(orchestrator, first))?.workerHost, "worker-a");
  const onRemovedHost = await claimEntryAsync(orchestrator, second);
  assert.equal(onRemovedHost?.workerHost, "worker-b");
  await orchestrator.applyUpdateAsync(second.id, 0, {
    type: "turn_completed",
    workspacePath: "/work/worker-b/MT-2",
  });

  orchestrator.settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 4 },
  });

  // The run on the removed pool is neither relocated nor recreated: same instance, same host.
  const stillRunning = orchestrator
    .snapshot()
    .running.find((entry) => entry.issue.id === second.id);
  assert.equal(stillRunning, onRemovedHost);
  assert.equal(stillRunning?.workerHost, "worker-b");
  assert.equal(stillRunning?.workspacePath, "/work/worker-b/MT-2");

  // New dispatches only consider the remaining pool; worker-a is at capacity so the next issue blocks.
  const third = normalizeIssue({
    id: "i3",
    identifier: "MT-3",
    title: "Three",
    state: "Todo",
    stateType: "unstarted",
  });
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([third]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "worker_host_capacity");
});

test("orchestrator snapshots capacity-blocked dispatch candidates", async () => {
  const globalSettings = parseConfig({ agent: { max_concurrent_agents: 1 } });
  const globalOrchestrator = new Orchestrator(globalSettings);
  const running = normalizeIssue({
    id: "running",
    identifier: "MT-RUN",
    title: "Running",
    state: { name: "Todo", type: "unstarted" },
  });
  const blocked = normalizeIssue({
    id: "blocked",
    identifier: "MT-BLOCK",
    title: "Blocked",
    state: { name: "Todo", type: "unstarted" },
  });
  assert.ok(await claimEntryAsync(globalOrchestrator, running));
  assert.deepEqual(await globalOrchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(globalOrchestrator.snapshot().blocked[0]?.reason, "global_concurrency_cap");

  const localSettings = parseConfig({
    agent: { max_concurrent_agents: 5 },
    status_overrides: { Todo: { agent: { max_concurrent_agents: 1 } } },
  });
  const localOrchestrator = new Orchestrator(localSettings);
  assert.ok(await claimEntryAsync(localOrchestrator, running));
  assert.deepEqual(await localOrchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(localOrchestrator.snapshot().blocked[0]?.reason, "local_concurrency_cap");

  const workerSettings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 5 },
  });
  const workerOrchestrator = new Orchestrator(workerSettings);
  assert.ok(await claimEntryAsync(workerOrchestrator, running));
  assert.deepEqual(await workerOrchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(workerOrchestrator.snapshot().blocked[0]?.reason, "worker_host_capacity");
});

test("orchestrator reschedules due retries that are still capacity-blocked", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({
    agent: { max_concurrent_agents: 1, max_retry_backoff_ms: 60_000 },
  });
  const orchestrator = new Orchestrator(settings, clock);
  const running = normalizeIssue({
    id: "running",
    identifier: "MT-RUN",
    title: "Running",
    state: { name: "Todo", type: "unstarted" },
  });
  const retryIssue = normalizeIssue({
    id: "capacity-blocked-retry",
    identifier: "MT-CAPACITY-RETRY",
    title: "Capacity blocked retry",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, running));
  orchestrator.state.retryAttempts.set(slotKey(retryIssue.id, 0), {
    issueId: retryIssue.id,
    identifier: retryIssue.identifier,
    attempt: 1,
    monotonicDeadlineMs: clock.monotonicMs() - 1,
    dueAtIso: "2025-12-31T23:59:59.999Z",
    slotIndex: 0,
    workerHost: null,
    workspacePath: "/work/MT-CAPACITY-RETRY",
    issueUrl: retryIssue.url ?? null,
    error: "agent exited",
  });

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([retryIssue]), []);
  let retry = orchestrator.snapshot().retrying[0];
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "global_concurrency_cap");
  assert.equal(retry?.attempt, 1);
  assert.equal(retry?.monotonicDeadlineMs, clock.monotonicMs() + 20_000);
  assert.equal(retry?.dueAtIso, "2026-01-01T00:00:20.000Z");
  assert.equal(retry?.error, "dispatch blocked by global concurrency cap");

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([retryIssue]), []);
  retry = orchestrator.snapshot().retrying[0];
  assert.equal(orchestrator.snapshot().blocked.length, 0);
  assert.equal(retry?.attempt, 1);
  assert.equal(retry?.monotonicDeadlineMs, clock.monotonicMs() + 20_000);

  clock.advance(20_000);
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([retryIssue]), []);
  retry = orchestrator.snapshot().retrying[0];
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "global_concurrency_cap");
  assert.equal(retry?.attempt, 1);
  assert.equal(retry?.monotonicDeadlineMs, clock.monotonicMs() + 20_000);
  assert.equal(retry?.dueAtIso, "2026-01-01T00:00:40.000Z");
});

test("orchestrator gates retry attempts until backoff is due and clears terminal retries", async () => {
  const clock = fakeClock();
  const settings = parseConfig({ agent: { max_retry_backoff_ms: 2_000 } });
  const orchestrator = new Orchestrator(settings, clock);
  const issue = normalizeIssue({
    id: "retry-1",
    identifier: "MT-RETRY",
    title: "Retry",
    state: { name: "Todo", type: "unstarted" },
  });
  const doneIssue = normalizeIssue({ ...issue, state: "Done", stateType: "completed" });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  await orchestrator.finishAsync(issue.id, 0, { remainsActive: true });
  const retry = orchestrator.snapshot().retrying[0];
  assert.equal(retry?.attempt, 1);
  // Issue will only be available for a retry after the retry backoff is due
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([issue]), []);
  // Advance the clock to make sure the retry backoff is due
  clock.advance(100_000);

  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, "MT-RETRY");
  assert.equal((await claimEntryAsync(orchestrator, issue))?.retryAttempt, 1);
  await orchestrator.finishAsync(issue.id, 0, { remainsActive: true });
  assert.equal(orchestrator.snapshot().retrying[0]?.attempt, 2);

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([doneIssue]), []);
  assert.equal(orchestrator.snapshot().retrying.length, 0);
});

test("orchestrator uses configured retry delays for failures and active continuations", async () => {
  const settings = parseConfig({ agent: { max_retry_backoff_ms: 60_000 } });
  const orchestrator = new Orchestrator(settings);
  const issue = normalizeIssue({
    id: "retry-delay",
    identifier: "MT-RETRY-DELAY",
    title: "Retry delay",
    state: { name: "Todo", type: "unstarted" },
  });

  assert.ok(await claimEntryAsync(orchestrator, issue));
  const beforeFailure = Date.now();
  await orchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    error: "agent exited",
    retryKind: "failure",
  });
  let retry = orchestrator.snapshot().retrying[0];
  assert.ok(retry);
  assert.equal(retry.attempt, 1);
  assert.ok(Date.parse(retry.dueAtIso) - beforeFailure >= 9_900);

  const continuationOrchestrator = new Orchestrator(settings);
  assert.ok(await claimEntryAsync(continuationOrchestrator, issue));
  const beforeContinuation = Date.now();
  await continuationOrchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    retryKind: "continuation",
  });
  retry = continuationOrchestrator.snapshot().retrying[0];
  assert.ok(retry);
  assert.equal(retry.attempt, 1);
  const continuationDelay = Date.parse(retry.dueAtIso) - beforeContinuation;
  assert.ok(continuationDelay >= 900 && continuationDelay <= 1_500);

  assert.equal((await claimEntryAsync(continuationOrchestrator, issue))?.retryAttempt, 1);
  const beforeSecondContinuation = Date.now();
  await continuationOrchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    retryKind: "continuation",
  });
  retry = continuationOrchestrator.snapshot().retrying[0];
  assert.ok(retry);
  assert.equal(retry.attempt, 2);
  const secondContinuationDelay = Date.parse(retry.dueAtIso) - beforeSecondContinuation;
  assert.ok(secondContinuationDelay >= 900 && secondContinuationDelay <= 1_500);

  assert.equal((await claimEntryAsync(continuationOrchestrator, issue))?.retryAttempt, 2);
  const beforeFailureAfterContinuations = Date.now();
  await continuationOrchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    error: "transient failure after healthy continuations",
    retryKind: "failure",
  });
  retry = continuationOrchestrator.snapshot().retrying[0];
  assert.ok(retry);
  assert.equal(retry.attempt, 3);
  const failureDelay = Date.parse(retry.dueAtIso) - beforeFailureAfterContinuations;
  assert.ok(failureDelay >= 39_900 && failureDelay <= 40_500);
});

test("orchestrator exhausts one durable budget across failures and continuations", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({
    agent: { max_retry_attempts: 1, max_retry_backoff_ms: 1 },
  });
  const issue = normalizeIssue({
    id: "retry-exhausted",
    identifier: "MT-EXHAUSTED",
    title: "Retry exhausted",
    state: { name: "Todo", type: "unstarted" },
  });
  const orchestrator = new Orchestrator(settings, clock);

  assert.ok(await claimEntryAsync(orchestrator, issue));
  const first = await orchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    error: "first failure",
    retryKind: "failure",
  });
  assert.equal(first?.exhausted, null);
  assert.equal(orchestrator.snapshot().retrying[0]?.attempt, 1);

  clock.advance(1);
  assert.equal((await claimEntryAsync(orchestrator, issue))?.retryAttempt, 1);
  const terminal = await orchestrator.finishAsync(issue.id, 0, {
    remainsActive: true,
    error: "second failure",
    retryKind: "failure",
  });
  assert.equal(terminal?.exhausted?.attempts, 2);
  assert.equal(terminal?.exhausted?.maxRetryAttempts, 1);
  assert.equal(orchestrator.snapshot().retrying.length, 0);
  assert.equal((await orchestrator.eligibleIssuesAsync([issue])).length, 0);
  assert.equal(await orchestrator.claimAsync(issue), null);

  const hydrated = hydrateState(serializeState(orchestrator.state), {
    now: clock.now(),
    monotonicNowMs: clock.monotonicMs(),
  });
  assert.equal(hydrated.exhausted.get(slotKey(issue.id, 0))?.error, "second failure");

  const continuationSettings = parseConfig({ agent: { max_retry_attempts: 0 } });
  const continuation = new Orchestrator(continuationSettings, clock);
  assert.ok(await claimEntryAsync(continuation, issue));
  const noRetry = await continuation.finishAsync(issue.id, 0, {
    remainsActive: true,
    retryKind: "continuation",
  });
  assert.equal(noRetry?.exhausted?.attempts, 1);

  const done = normalizeIssue({ ...issue, state: "Done", stateType: "completed" });
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([done]), []);
  assert.equal(orchestrator.snapshot().exhausted.length, 0);
});

test("orchestrator retry dispatch reopens slots blocked only by stale claims", async () => {
  const settings = parseConfig();
  const orchestrator = new Orchestrator(settings);
  const issue = normalizeIssue({
    id: "stale-retry",
    identifier: "MT-STALE",
    title: "Retry stale claim",
    state: { name: "Todo", type: "unstarted" },
  });
  orchestrator.state.claimed.add(slotKey(issue.id, 0));
  orchestrator.state.retryAttempts.set(slotKey(issue.id, 0), {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    error: "agent exited: boom",
  });

  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, "MT-STALE");
  const claim = await claimEntryAsync(orchestrator, issue);
  assert.equal(claim?.slotIndex, 0);
  assert.equal(claim?.retryAttempt, 1);
  assert.equal(orchestrator.snapshot().retrying.length, 0);
});

test("orchestrator retries an ensemble issue in its original slot", async () => {
  const settings = parseConfig({ agent: { ensemble_size: 3 } });
  const orchestrator = new Orchestrator(settings);
  const issue = normalizeIssue({
    id: "ensemble-retry",
    identifier: "MT-ENSEMBLE-RETRY",
    title: "Retry slot",
    state: { name: "Todo", type: "unstarted" },
  });

  orchestrator.state.retryAttempts.set(slotKey(issue.id, 2), {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    slotIndex: 2,
    error: "agent exited",
  });

  assert.equal((await claimEntryAsync(orchestrator, issue))?.slotIndex, 2);
});

test("orchestrator workerCapacityAvailable consults capacityProbe.canAcquire when present", async () => {
  const settings = parseConfig();
  let available = false;
  const probe = { governs: () => true, canAcquire: () => available };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "probe-capacity",
    identifier: "MT-PROBE",
    title: "Probe",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.deepEqual(await orchestrator.eligibleIssuesAsync([issue]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "worker_host_capacity");
  assert.equal(await orchestrator.claimAsync(issue), null);

  available = true;
  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, "MT-PROBE");
  assert.ok(await claimReservation(orchestrator, issue));
});

test("orchestrator claimAsync with a governing probe returns a host-less reservation (never a running entry)", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "reserved-issue",
    identifier: "MT-RESERVED",
    title: "Reserved",
    state: "Todo",
    stateType: "unstarted",
  });

  const reservation = await claimReservation(orchestrator, issue);
  assert.ok(reservation);
  assert.equal(reservation?.issueId, issue.id);
  assert.equal(reservation?.slotIndex, 0);
  assert.equal(reservation?.affinityHost, null);
  assert.equal(reservation?.retryAttempt, null);
  // The slot is held (claimed + reserved) but NO running entry exists and NO host
  // string of any kind was recorded.
  assert.equal(orchestrator.state.claimed.has(slotKey(issue.id, 0)), true);
  assert.equal(orchestrator.state.reserved.has(slotKey(issue.id, 0)), true);
  assert.equal(orchestrator.state.running.size, 0);
  assert.equal(orchestrator.snapshot().running.length, 0);
  assert.equal(orchestrator.snapshot().reserving[0]?.issueId, issue.id);
  assert.equal(orchestrator.snapshot().reserving[0]?.affinityHost, null);
  // The held slot cannot be double-reserved.
  assert.equal(await orchestrator.claimAsync(issue), null);
});

test("orchestrator reservation carries affinityHost = retry.workerHost (retry affinity preserved)", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "affinity-issue",
    identifier: "MT-AFFINITY",
    title: "Affinity",
    state: "Todo",
    stateType: "unstarted",
  });

  orchestrator.state.retryAttempts.set(slotKey(issue.id, 0), {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "warm-worker-7:2200",
    error: "agent exited",
  });

  const reservation = await claimReservation(orchestrator, issue);
  assert.equal(reservation?.affinityHost, "warm-worker-7:2200");
  assert.equal(reservation?.retryAttempt, 1);
  // The due retry entry was consumed (stashed on the reservation record).
  assert.equal(orchestrator.state.retryAttempts.size, 0);
});

test("orchestrator static sshHosts path unchanged when no capacity probe is present", async () => {
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a:2200", "worker-b:2200"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 2 },
  });
  const orchestrator = new Orchestrator(settings);
  const first = normalizeIssue({
    id: "s1",
    identifier: "MT-S1",
    title: "One",
    state: "Todo",
    stateType: "unstarted",
  });
  const second = normalizeIssue({
    id: "s2",
    identifier: "MT-S2",
    title: "Two",
    state: "Todo",
    stateType: "unstarted",
  });

  const firstEntry = await claimEntryAsync(orchestrator, first);
  const secondEntry = await claimEntryAsync(orchestrator, second);
  assert.equal(firstEntry?.workerHost, "worker-a:2200");
  assert.equal(secondEntry?.workerHost, "worker-b:2200");
  assert.equal(await claimEntryAsync(orchestrator, first), null);
});

test("orchestrator bindReservationAsync mints the RunningEntry with the CONCRETE bound host", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, clock, createState(), probe);
  const issue = normalizeIssue({
    id: "bind-host-issue",
    identifier: "MT-BIND",
    title: "Bind host",
    state: "Todo",
    stateType: "unstarted",
  });

  const reservation = await claimReservation(orchestrator, issue);
  assert.ok(reservation);

  // startedAt is the BIND time, so run seconds never bill the provision wait.
  clock.advance(5_000);
  const entry = await orchestrator.bindReservationAsync(reservation!, "leased-worker-3:2200");
  assert.equal(entry?.workerHost, "leased-worker-3:2200");
  assert.equal(entry?.startedAt.toISOString(), "2026-01-01T00:00:05.000Z");
  assert.equal(entry?.slotIndex, 0);
  // reserved -> running: the slot stays claimed and the reserving lane empties.
  assert.equal(orchestrator.state.reserved.size, 0);
  assert.equal(orchestrator.state.claimed.has(slotKey(issue.id, 0)), true);
  assert.equal(
    orchestrator.state.running.get(slotKey(issue.id, 0))?.workerHost,
    "leased-worker-3:2200",
  );
  assert.equal(orchestrator.snapshot().reserving.length, 0);
  assert.equal(orchestrator.snapshot().running[0]?.workerHost, "leased-worker-3:2200");

  // Bind is single-shot: the token was retired with the record.
  assert.equal(await orchestrator.bindReservationAsync(reservation!, "leased-worker-4:2200"), null);
});

test("orchestrator cancelReservationAsync frees the slot with NO retry record, leaving the slot re-claimable", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "cancel-issue",
    identifier: "MT-CANCEL",
    title: "Cancel",
    state: "Todo",
    stateType: "unstarted",
  });

  const reservation = await claimReservation(orchestrator, issue);
  assert.ok(reservation);
  assert.equal(orchestrator.state.claimed.has(slotKey(issue.id, 0)), true);
  const retryAttemptsBefore = orchestrator.state.retryAttempts.size;

  await orchestrator.cancelReservationAsync(reservation!);

  assert.equal(orchestrator.state.reserved.has(slotKey(issue.id, 0)), false);
  assert.equal(orchestrator.state.claimed.has(slotKey(issue.id, 0)), false);
  assert.equal(orchestrator.snapshot().retrying.length, 0);
  assert.equal(orchestrator.state.retryAttempts.size, retryAttemptsBefore);
  assert.equal(orchestrator.snapshot().usageTotals.secondsRunning, 0);

  // Idempotent: a second cancel of the same (retired) token is a no-op.
  await orchestrator.cancelReservationAsync(reservation!);

  // A cancelled reservation cannot be bound...
  assert.equal(await orchestrator.bindReservationAsync(reservation!, "leased-worker-9:2200"), null);
  // ...and the slot is immediately re-claimable.
  const reclaim = await claimReservation(orchestrator, issue);
  assert.equal(reclaim?.slotIndex, 0);
});

test("orchestrator bindReservationAsync is token-guarded: a cancel + re-reserve defeats a late bind (ABA)", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "aba-issue",
    identifier: "MT-ABA",
    title: "ABA",
    state: "Todo",
    stateType: "unstarted",
  });

  const first = await claimReservation(orchestrator, issue);
  assert.ok(first);
  await orchestrator.cancelReservationAsync(first!);
  const second = await claimReservation(orchestrator, issue);
  assert.ok(second);
  assert.notEqual(first?.token, second?.token);

  // The FIRST acquire resolves late: its bind must NOT activate against the
  // successor's record.
  assert.equal(await orchestrator.bindReservationAsync(first!, "stale-worker:2200"), null);
  assert.equal(orchestrator.state.reserved.size, 1);
  // A stale cancel must not free the successor's slot either.
  await orchestrator.cancelReservationAsync(first!);
  assert.equal(orchestrator.state.reserved.size, 1);

  // The successor binds normally.
  const entry = await orchestrator.bindReservationAsync(second!, "fresh-worker:2200");
  assert.equal(entry?.workerHost, "fresh-worker:2200");
});

test("orchestrator cancelReservationAsync restores the consumed RetryEntry without clobbering a newer one", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "restore-issue",
    identifier: "MT-RESTORE",
    title: "Restore",
    state: "Todo",
    stateType: "unstarted",
  });
  const key = slotKey(issue.id, 0);
  const consumed = {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 3,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "warm-worker-7:2200",
    workspacePath: "/work/MT-RESTORE",
    error: "agent exited",
  };
  orchestrator.state.retryAttempts.set(key, consumed);

  const reservation = await claimReservation(orchestrator, issue);
  assert.equal(orchestrator.state.retryAttempts.has(key), false);
  await orchestrator.cancelReservationAsync(reservation!);
  // Restored verbatim: affinity host and attempt counter survive the capacity miss.
  assert.deepEqual(orchestrator.state.retryAttempts.get(key), consumed);

  // A second round: when a NEWER entry occupies the key at cancel time, the
  // restore must not clobber it.
  const again = await claimReservation(orchestrator, issue);
  assert.ok(again);
  const newer = { ...consumed, attempt: 9, workerHost: "warm-worker-9:2200" };
  orchestrator.state.retryAttempts.set(key, newer);
  await orchestrator.cancelReservationAsync(again!);
  assert.deepEqual(orchestrator.state.retryAttempts.get(key), newer);
});

test("orchestrator counts reserved slots against the global concurrency cap", async () => {
  const settings = parseConfig({ agent: { max_concurrent_agents: 1 } });
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const reservedIssue = normalizeIssue({
    id: "cap-reserved",
    identifier: "MT-CAP-RESERVED",
    title: "Reserved",
    state: "Todo",
    stateType: "unstarted",
  });
  const blockedIssue = normalizeIssue({
    id: "cap-blocked",
    identifier: "MT-CAP-BLOCKED",
    title: "Blocked",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.ok(await claimReservation(orchestrator, reservedIssue));
  // The in-acquire reservation holds the single global slot at BOTH computation
  // sites: eligibility and claim's precheck.
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blockedIssue]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "global_concurrency_cap");
  assert.equal(await orchestrator.claimAsync(blockedIssue), null);
});

test("orchestrator counts reserved slots against per-state concurrency caps", async () => {
  const settings = parseConfig({
    agent: { max_concurrent_agents: 5 },
    status_overrides: { Todo: { agent: { max_concurrent_agents: 1 } } },
  });
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const reservedIssue = normalizeIssue({
    id: "state-cap-reserved",
    identifier: "MT-STATE-CAP-RESERVED",
    title: "Reserved",
    state: "Todo",
    stateType: "unstarted",
  });
  const blockedIssue = normalizeIssue({
    id: "state-cap-blocked",
    identifier: "MT-STATE-CAP-BLOCKED",
    title: "Blocked",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.ok(await claimReservation(orchestrator, reservedIssue));
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blockedIssue]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "local_concurrency_cap");
  assert.equal(await orchestrator.claimAsync(blockedIssue), null);
});

test("orchestrator releaseStaleClaimsForRetry skips a live reservation's claimed key", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig({ agent: { ensemble_size: 2, max_concurrent_agents: 4 } });
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, clock, createState(), probe);
  const issue = normalizeIssue({
    id: "stale-skip-issue",
    identifier: "MT-STALE-SKIP",
    title: "Stale skip",
    state: "Todo",
    stateType: "unstarted",
  });

  // Slot 0 is mid-acquire (claimed-without-running, a legitimate state now).
  const reservation = await claimReservation(orchestrator, issue);
  assert.equal(reservation?.slotIndex, 0);
  // Slot 1 has a DUE retry, which triggers releaseStaleClaimsForRetry.
  orchestrator.state.retryAttempts.set(slotKey(issue.id, 1), {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
    slotIndex: 1,
    error: "agent exited",
  });

  assert.equal((await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier, issue.identifier);
  // The live reservation survived the stale-claim release...
  assert.equal(orchestrator.state.reserved.has(slotKey(issue.id, 0)), true);
  assert.equal(orchestrator.state.claimed.has(slotKey(issue.id, 0)), true);
  // ...so the retry claim lands on ITS slot, never duplicating slot 0.
  const retryReservation = await claimReservation(orchestrator, issue);
  assert.equal(retryReservation?.slotIndex, 1);
});

test("orchestrator expiry sweep cancels a past-expiry reservation and restores its retry entry", async () => {
  const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, clock, createState(), probe);
  const issue = normalizeIssue({
    id: "expiry-issue",
    identifier: "MT-EXPIRY",
    title: "Expiry",
    state: "Todo",
    stateType: "unstarted",
  });
  const key = slotKey(issue.id, 0);
  const consumed = {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 2,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(clock.now().getTime() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "warm-worker-2:2200",
    error: "agent exited",
  };
  orchestrator.state.retryAttempts.set(key, consumed);

  const reservation = await claimReservation(orchestrator, issue);
  assert.ok(reservation);
  // Default acquireTimeoutMs (30s, no workerPool configured): expiry = 2x + 60s grace.
  assert.equal(reservation?.expiresAtMonotonicMs, clock.monotonicMs() + 120_000);

  // Not yet expired: the sweep leaves the reservation alone.
  clock.advance(119_999);
  await orchestrator.eligibleIssuesAsync([]);
  assert.equal(orchestrator.state.reserved.size, 1);

  // Past expiry: the sweep cancels (a hung acquire cannot strand the slot) and
  // restores the consumed retry entry.
  clock.advance(1);
  await orchestrator.eligibleIssuesAsync([]);
  assert.equal(orchestrator.state.reserved.size, 0);
  assert.equal(orchestrator.state.claimed.has(key), false);
  assert.deepEqual(orchestrator.state.retryAttempts.get(key), consumed);
  // A late successful acquire after the sweep is token-guarded to a null bind.
  assert.equal(await orchestrator.bindReservationAsync(reservation!, "late-worker:2200"), null);
});

test("orchestrator cleanupIssueAsync cancels a mid-acquire reservation and clears its retry state", async () => {
  const settings = parseConfig();
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "cleanup-reserved-issue",
    identifier: "MT-CLEANUP-RESERVED",
    title: "Cleanup reserved",
    state: "Todo",
    stateType: "unstarted",
  });
  const key = slotKey(issue.id, 0);
  orchestrator.state.retryAttempts.set(key, {
    issueId: issue.id,
    identifier: issue.identifier,
    attempt: 1,
    monotonicDeadlineMs: 0,
    dueAtIso: new Date(Date.now() - 1).toISOString(),
    slotIndex: 0,
    workerHost: "warm-worker-1:2200",
    error: "agent exited",
  });
  const reservation = await claimReservation(orchestrator, issue);
  assert.ok(reservation);

  await orchestrator.cleanupIssueAsync(issue.id);

  assert.equal(orchestrator.state.reserved.size, 0);
  assert.equal(orchestrator.state.claimed.size, 0);
  // The restore-then-delete composition: the restored retry entry was removed by
  // the issue-wide retry cleanup.
  assert.equal(orchestrator.state.retryAttempts.size, 0);
  assert.equal(orchestrator.state.completed.has(issue.id), true);
  // The in-flight acquire resolves afterwards: its bind is a guarded null.
  assert.equal(await orchestrator.bindReservationAsync(reservation!, "late-worker:2200"), null);
});

test("orchestrator refreshRunningIssueAsync updates reserved records' issue for cap accounting", async () => {
  const settings = parseConfig({
    agent: { max_concurrent_agents: 5 },
    status_overrides: { "In Progress": { agent: { max_concurrent_agents: 1 } } },
  });
  const probe = { governs: () => true, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "refresh-reserved-issue",
    identifier: "MT-REFRESH-RESERVED",
    title: "Refresh reserved",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.ok(await claimReservation(orchestrator, issue));
  await orchestrator.refreshRunningIssueAsync({
    ...issue,
    state: "In Progress",
    stateType: "started",
  });
  assert.equal(orchestrator.state.reserved.get(slotKey(issue.id, 0))?.issue.state, "In Progress");

  // The refreshed state feeds per-state cap accounting during a long acquire.
  const blocked = normalizeIssue({
    id: "refresh-reserved-blocked",
    identifier: "MT-REFRESH-RESERVED-BLOCKED",
    title: "Blocked",
    state: "In Progress",
    stateType: "started",
  });
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "local_concurrency_cap");
});

test("orchestrator reserved map stays empty on the static path (no governing probe)", async () => {
  const orchestrator = new Orchestrator(parseConfig({ agent: { max_concurrent_agents: 4 } }));
  for (let index = 0; index < 4; index += 1) {
    const issue = normalizeIssue({
      id: `static-${index}`,
      identifier: `MT-STATIC-${index}`,
      title: "Static",
      state: "Todo",
      stateType: "unstarted",
    });
    assert.ok(await claimEntryAsync(orchestrator, issue));
    assert.equal(orchestrator.state.reserved.size, 0);
    assert.equal(orchestrator.snapshot().reserving.length, 0);
  }
});

test("cap parity property: running + reserved never exceeds the cap and claimed === union(running, reserved)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }),
      fc.array(
        fc.record({
          op: fc.constantFrom("claim", "bind", "cancel", "finish"),
          pick: fc.nat({ max: 40 }),
        }),
        { maxLength: 80 },
      ),
      async (maxConcurrent, ops) => {
        const clock = fakeClock(new Date("2026-01-01T00:00:00.000Z"));
        const settings = parseConfig({ agent: { max_concurrent_agents: maxConcurrent } });
        const probe = { governs: () => true, canAcquire: () => true };
        const orchestrator = new Orchestrator(settings, clock, createState(), probe);
        const issues = Array.from({ length: 6 }, (_, index) =>
          normalizeIssue({
            id: `prop-${index}`,
            identifier: `MT-PROP-${index}`,
            title: "Prop",
            state: "Todo",
            stateType: "unstarted",
          }),
        );
        const reservations: SlotReservation[] = [];
        const runningSlots: Array<{ issueId: string; slotIndex: number }> = [];

        const assertInvariants = (): void => {
          assert.ok(
            orchestrator.state.running.size + orchestrator.state.reserved.size <= maxConcurrent,
          );
          const union = new Set([
            ...orchestrator.state.running.keys(),
            ...orchestrator.state.reserved.keys(),
          ]);
          assert.equal(orchestrator.state.claimed.size, union.size);
          for (const key of union) assert.ok(orchestrator.state.claimed.has(key));
        };

        for (const { op, pick } of ops) {
          if (op === "claim") {
            const issue = issues[pick % issues.length]!;
            const result = await orchestrator.claimAsync(issue);
            if (result) {
              assert.equal(result.kind, "reserved");
              if (result.kind === "reserved") reservations.push(result.reservation);
            }
          } else if (op === "bind" && reservations.length > 0) {
            const [reservation] = reservations.splice(pick % reservations.length, 1);
            const entry = await orchestrator.bindReservationAsync(
              reservation!,
              `worker-${pick}:2200`,
            );
            if (entry) {
              runningSlots.push({ issueId: reservation!.issueId, slotIndex: entry.slotIndex });
            }
          } else if (op === "cancel" && reservations.length > 0) {
            const [reservation] = reservations.splice(pick % reservations.length, 1);
            await orchestrator.cancelReservationAsync(reservation!);
          } else if (op === "finish" && runningSlots.length > 0) {
            const [slot] = runningSlots.splice(pick % runningSlots.length, 1);
            clock.advance(1_000);
            await orchestrator.finishAsync(slot!.issueId, slot!.slotIndex, {
              remainsActive: true,
            });
          }
          assertInvariants();
        }
      },
    ),
    { numRuns: 200 },
  );
});

test("orchestrator workerCapacityAvailable falls through to local (true) when probe is present but not governing", async () => {
  // A disabled (reloaded-off) pool's probe is still installed for the lifetime, but
  // its canAcquire() returns false. When it no longer governs capacity the
  // orchestrator must NOT block on it; it must fall through to the static/local
  // path. With no ssh_hosts the local path always has capacity (true), so eligible
  // work resumes instead of being permanently blocked as worker_host_capacity.
  const settings = parseConfig();
  const probe = { governs: () => false, canAcquire: () => false };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "fallthrough-local",
    identifier: "MT-FALLTHROUGH-LOCAL",
    title: "Fallthrough local",
    state: "Todo",
    stateType: "unstarted",
  });

  assert.equal(
    (await orchestrator.eligibleIssuesAsync([issue]))[0]?.identifier,
    "MT-FALLTHROUGH-LOCAL",
  );
  assert.equal(orchestrator.snapshot().blocked.length, 0);
});

test("orchestrator workerCapacityAvailable honors static ssh_hosts when probe is present but not governing", async () => {
  // When the probe does not govern, the static sshHosts host-selection path is the
  // source of truth: a saturated host pool still reports no capacity.
  const settings = parseConfig({
    worker: { ssh_hosts: ["worker-a"], max_concurrent_agents_per_host: 1 },
    agent: { max_concurrent_agents: 5 },
  });
  const probe = { governs: () => false, canAcquire: () => true };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const running = normalizeIssue({
    id: "static-running",
    identifier: "MT-STATIC-RUN",
    title: "Running",
    state: "Todo",
    stateType: "unstarted",
  });
  const blocked = normalizeIssue({
    id: "static-blocked",
    identifier: "MT-STATIC-BLOCK",
    title: "Blocked",
    state: "Todo",
    stateType: "unstarted",
  });

  // The claim takes the static selectWorkerHost path (real host, no reservation).
  assert.equal((await claimEntryAsync(orchestrator, running))?.workerHost, "worker-a");
  assert.deepEqual(await orchestrator.eligibleIssuesAsync([blocked]), []);
  assert.equal(orchestrator.snapshot().blocked[0]?.reason, "worker_host_capacity");
});

test("orchestrator claimAsync does NOT reserve when probe is present but not governing", async () => {
  // A non-governing probe must use the normal selectWorkerHost path, which yields
  // a running entry with null/local host (no ssh_hosts) instead of a reservation.
  const settings = parseConfig();
  const probe = { governs: () => false, canAcquire: () => false };
  const orchestrator = new Orchestrator(settings, systemClock, createState(), probe);
  const issue = normalizeIssue({
    id: "no-reservation",
    identifier: "MT-NO-RESERVATION",
    title: "No reservation",
    state: "Todo",
    stateType: "unstarted",
  });

  const entry = await claimEntryAsync(orchestrator, issue);
  assert.ok(entry);
  assert.equal(entry?.workerHost, null);
  assert.equal(orchestrator.state.reserved.size, 0);
});
