import fs from "node:fs/promises";
import path from "node:path";

import { BoardStore } from "@lorenz/local-tracker";
import type { AcceptanceReport } from "@lorenz/domain";
import { assert, tempDir } from "@lorenz/test-utils";
import { beforeAll, test } from "vitest";

import { registerBuiltinBackends } from "../src/daemon.js";
import {
  createTrackerClient,
  LorenzRuntime,
  parseConfig,
  runAgentAttempt,
  runtimeAdapters,
} from "../src/index.js";

// Real board files, git workspace, shell checks, ACP processes and MCP tool calls. Only the
// models are scripted, by a bridge that plays the implementer or the reviewer.

beforeAll(() => {
  registerBuiltinBackends();
});

const acpModule = new URL(
  "../../../packages/acp/node_modules/@agentclientprotocol/sdk/dist/acp.js",
  import.meta.url,
).href;

const bridgeSource = `
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(acpModule)};

const [role, transcript] = process.argv.slice(2);
const record = (entry) => fs.appendFileSync(transcript, JSON.stringify({ role, ...entry }) + "\\n");
const drafts = ["not javascript", "export const parse = (s) => s.split(',');", "export const parse = (s) => (s ? s.split(',') : []);"];

class Agent {
  constructor(connection) { this.connection = connection; this.turn = 0; }
  initialize() { return { protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} }; }
  authenticate() { return {}; }
  newSession(params) {
    this.cwd = params.cwd;
    this.servers = params.mcpServers;
    record({ mcpServers: params.mcpServers.length });
    return { sessionId: role };
  }
  async moveIssue(status) {
    const [server] = this.servers;
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "local_update_status", arguments: { issueId: "BOARD-1", status } } }),
    });
    record({ status, response: await response.text() });
  }
  update(sessionId, update) { return this.connection.sessionUpdate({ sessionId, update }); }
  async prompt({ sessionId, prompt }) {
    this.turn += 1;
    record({ prompt: prompt.map((block) => block.text ?? "").join("") });
    const file = path.join(this.cwd, "parse.mjs");
    if (role === "implementer") {
      fs.writeFileSync(file, drafts[this.turn - 1]);
      await this.update(sessionId, { sessionUpdate: "tool_call", toolCallId: String(this.turn), title: "edit" });
      if (this.turn === 1) await this.moveIssue("Done");
      await this.moveIssue("In Review");
    } else {
      fs.writeFileSync(path.join(this.cwd, "reviewer-cache.tmp"), "scratch");
      if (role === "tamperer") fs.appendFileSync(file, "// fixed it for you");
      const { parse } = await import("file://" + file);
      const verdict = role === "tamperer" || parse("").length === 0
        ? { verdict: "accept", summary: "Handles empty input.", findings: [] }
        : { verdict: "reject", summary: "Empty input is wrong.", findings: ['parse("") is not empty'] };
      const text = "\`\`\`json\\n" + JSON.stringify(verdict) + "\\n\`\`\`";
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    return { stopReason: "end_turn" };
  }
  cancel() {}
}
new acp.AgentSideConnection((connection) => new Agent(connection), acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`;

interface TranscriptEntry {
  role: string;
  mcpServers?: number;
  prompt?: string;
  status?: string;
  response?: string;
}

async function runBoard(reviewer: "reviewer" | "tamperer") {
  const root = await tempDir(`lorenz-acceptance-${reviewer}`);
  const board = path.join(root, "board");
  const transcriptPath = path.join(root, "transcript.jsonl");
  const bridge = path.join(root, "bridge.mjs");
  await fs.mkdir(board);
  await fs.writeFile(bridge, bridgeSource);
  await fs.writeFile(transcriptPath, "");
  const store = new BoardStore(board);
  await store.create({
    title: "Parse a list",
    body: "Empty input gives an empty list.",
    status: "Todo",
  });

  const command = (role: string) => `${process.execPath} ${bridge} ${role} ${transcriptPath}`;
  const settings = parseConfig({
    tracker: {
      kind: "local",
      path: board,
      active_states: ["Todo", "In Progress"],
      terminal_states: ["Done", "Cancelled"],
    },
    workspace: { root: path.join(root, "workspaces") },
    hooks: {
      after_create:
        "git init -q . && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init",
    },
    acceptance: {
      state: "In Review",
      accepted_state: "Done",
      checks: [{ name: "imports", run: `${process.execPath} -e 'import("./parse.mjs")'` }],
      review: { agent: reviewer },
    },
    agent: { kind: "implementer", max_retry_attempts: 0 },
    agents: {
      implementer: { executor: "acp", bridge_command: command("implementer") },
      [reviewer]: { executor: "acp", bridge_command: command(reviewer) },
    },
    server: { host: "127.0.0.1", port: 0 },
  });
  const phases: AcceptanceReport[] = [];
  const runtime = new LorenzRuntime({
    ...runtimeAdapters,
    workflow: {
      path: "/WORKFLOW.md",
      config: {},
      promptTemplate: "Do {{ issue.title }}",
      settings,
    },
    client: createTrackerClient(settings),
    runner: runAgentAttempt,
    onAgentUpdate: (_issue, update) => {
      if (update.type === "acceptance") phases.push(update.message);
    },
  });
  await runtime.pollOnce({ waitForRuns: true });
  runtime.stop();
  const transcript = (await fs.readFile(transcriptPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TranscriptEntry);
  return {
    issue: await store.readContent("BOARD-1"),
    snapshot: runtime.snapshot(),
    transcript,
    phases: phases.map((report) => report.phase),
  };
}

test("work reaches Done only after Lorenz has verified it", { timeout: 60_000 }, async () => {
  const { issue, snapshot, transcript, phases } = await runBoard("reviewer");

  const premature = transcript.find((entry) => entry.status === "Done");
  assert.match(premature?.response ?? "", /is set by Lorenz after it verifies the work/);

  const implementerPrompts = transcript.filter((e) => e.role === "implementer" && e.prompt);
  assert.equal(implementerPrompts.length, 3);
  assert.match(implementerPrompts[1]!.prompt!, /FAIL: imports/);
  assert.match(implementerPrompts[2]!.prompt!, /parse\(""\) is not empty/);

  const reviewerSessions = transcript.filter((e) => e.role === "reviewer" && "mcpServers" in e);
  assert.deepEqual(
    reviewerSessions.map((entry) => entry.mcpServers),
    [0, 0],
  );
  assert.deepEqual(
    phases.filter((phase) => phase !== "checking" && phase !== "reviewing"),
    ["rejected", "rejected", "accepted"],
  );

  assert.equal(issue.status, "Done");
  assert.match(JSON.stringify(issue.comments), /passed on round 3 of 3/);
  const [run] = snapshot.runHistory;
  assert.equal(run?.outcome, "success");
  assert.equal(run?.acceptance?.phase, "accepted");
  // The agent never committed parse.mjs, so the receipt must not claim the commit contains it.
  assert.equal(run?.acceptance?.dirty, true);
  assert.match(run?.acceptance?.revision ?? "", /^[0-9a-f]{40}$/);
});

test("a reviewer that edits the work cannot approve it", { timeout: 60_000 }, async () => {
  const { issue, snapshot } = await runBoard("tamperer");
  assert.equal(issue.status, "In Review");
  assert.equal(snapshot.runHistory[0]?.outcome, "exhausted");
  assert.match(snapshot.runHistory[0]?.error ?? "", /acceptance_review_tampered/);
});
