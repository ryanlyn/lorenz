import { readFile } from "node:fs/promises";
import path from "node:path";

import { DiscordTrackerClient, discordTrackerOptions } from "@lorenz/discord-tracker";
import { LocalTrackerClient } from "@lorenz/local-tracker";
import { SlackTrackerClient, slackTrackerOptions } from "@lorenz/slack-tracker";
import { beforeAll, test } from "vitest";
import { parse as parseYaml } from "yaml";
import { assert } from "@lorenz/test-utils";

import { registerBuiltinBackends } from "../src/daemon.js";

import {
  createTrackerClient,
  JiraClient,
  JiraMcpClient,
  memoryIssuesFromEnv,
  MemoryTrackerClient,
  parseConfig,
} from "@lorenz/cli";

// createTrackerClient resolves the configured kind through the process-default tracker
// registry, so populate it the same way the CLI entrypoints do.
beforeAll(() => {
  registerBuiltinBackends();
});

function frontmatter(raw: string): Record<string, unknown> {
  const end = raw.indexOf("\n---", 3);
  return parseYaml(raw.slice(raw.indexOf("\n") + 1, end)) as Record<string, unknown>;
}

function body(raw: string): string {
  const end = raw.indexOf("\n---", 3);
  return raw.slice(raw.indexOf("\n", end + 1) + 1).trim();
}

test("memory tracker adapter returns configured issues and filters by id", async () => {
  const client = new MemoryTrackerClient([
    {
      id: "one",
      identifier: "MT-1",
      title: "One",
      state: "Todo",
      stateType: "unstarted",
      labels: ["Lorenz:Backend"],
    },
    { id: "two", identifier: "MT-2", title: "Two", state: "Done", stateType: "completed" },
  ]);

  const candidates = await client.fetchCandidateIssues();
  assert.deepEqual(
    candidates.map((issue) => issue.identifier),
    ["MT-1", "MT-2"],
  );
  assert.deepEqual(candidates[0]?.labels, ["lorenz:backend"]);

  candidates[0]!.labels.push("mutated");
  const byId = await client.fetchIssuesByIds(["two", "missing", "one"]);
  assert.deepEqual(
    byId.map((issue) => issue.identifier),
    ["MT-1", "MT-2"],
  );
  assert.deepEqual((await client.fetchCandidateIssues())[0]?.labels, ["lorenz:backend"]);
});

test("tracker factory selects memory adapter from workflow settings and JSON env", async () => {
  const settings = parseConfig({ tracker: { kind: "memory" } }, {});
  const client = createTrackerClient(settings, {
    LORENZ_MEMORY_TRACKER_ISSUES_JSON: JSON.stringify([
      { id: "env", identifier: "MT-ENV", title: "Env", state: "Todo", stateType: "unstarted" },
    ]),
  });

  assert.ok(client instanceof MemoryTrackerClient);
  assert.deepEqual(
    (await client.fetchCandidateIssues()).map((issue) => issue.identifier),
    ["MT-ENV"],
  );
  assert.deepEqual(memoryIssuesFromEnv({ LORENZ_MEMORY_TRACKER_ISSUES_JSON: "[]" }), []);
  assert.throws(
    () => memoryIssuesFromEnv({ LORENZ_MEMORY_TRACKER_ISSUES_JSON: "{}" }),
    /must be a JSON array/,
  );
});

test("tracker factory selects Jira adapters from workflow settings", () => {
  const jira = parseConfig(
    {
      tracker: {
        kind: "jira",
        base_url: "https://example.atlassian.net",
        email: "bot@example.com",
        api_key: "jira-token",
        project_keys: ["ENG"],
      },
    },
    {},
  );
  assert.ok(createTrackerClient(jira) instanceof JiraClient);

  const jiraMcp = parseConfig(
    {
      tracker: {
        kind: "jira-mcp",
        project_keys: ["ENG"],
        mcp: { url: "http://127.0.0.1:5123/mcp" },
      },
    },
    {},
  );
  assert.ok(createTrackerClient(jiraMcp) instanceof JiraMcpClient);
});

test("tracker factory rejects unregistered tracker kinds with the known kinds", () => {
  const settings = parseConfig({ tracker: { kind: "github" } }, {});
  assert.throws(
    () => createTrackerClient(settings),
    /unsupported tracker\.kind: github \(known kinds: discord, jira, jira-mcp, linear, local, memory, slack\)/,
  );
});

test("tracker factory selects local adapter from the workflow-local fixture", async () => {
  const raw = await readFile(
    path.join(import.meta.dirname, "../../../test/fixtures/workflow-local.md"),
    "utf8",
  );
  const settings = parseConfig(frontmatter(raw), {});
  assert.equal(settings.tracker.kind, "local");
  assert.ok(createTrackerClient(settings) instanceof LocalTrackerClient);
});

test("shipped WORKFLOW.local.md selects a local tracker client with a real playbook body", async () => {
  const raw = await readFile(path.join(import.meta.dirname, "../../../WORKFLOW.local.md"), "utf8");
  const settings = parseConfig(frontmatter(raw), {});
  assert.equal(settings.tracker.kind, "local");
  assert.equal(settings.tracker.options.path, ".lorenz/local/lorenz");
  assert.ok(createTrackerClient(settings) instanceof LocalTrackerClient);

  const prose = body(raw);
  assert.ok(prose.split("\n").length > 20, "local playbook body should be a real playbook");
  assert.match(prose, /local_update_status/);
  assert.match(prose, /local_comment/);
  assert.match(prose, /local_create_issue/);
  assert.notMatch(prose, /stop and ask the user to configure Linear/i);

  // A worker only has its cloned repo workspace + the rendered issue context, not the
  // daemon's board directory, so the playbook must NOT instruct reading the board file for
  // state. State comes from the rendered `Current status` line instead. (A passing
  // "BOARD-<n>.md" reference is fine; an instruction to READ it for state is not.)
  assert.notMatch(prose, /read the issue file/i);
  assert.notMatch(prose, /read .*BOARD-<n>\.md/i);
  assert.match(prose, /Current status/);
});

test("tracker factory selects slack adapter from the workflow-slack fixture", async () => {
  const raw = await readFile(
    path.join(import.meta.dirname, "../../../test/fixtures/workflow-slack.md"),
    "utf8",
  );
  const settings = parseConfig(frontmatter(raw), {
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_BOT_USER_ID: "U999",
  });
  assert.equal(settings.tracker.kind, "slack");
  assert.deepEqual(slackTrackerOptions(settings).channels, ["C0123456789"]);
  assert.equal(slackTrackerOptions(settings).botUserId, "U999");
  assert.ok(createTrackerClient(settings) instanceof SlackTrackerClient);
});

test("shipped WORKFLOW.chat.md selects Discord and keeps a switchable Slack bundle", async () => {
  const raw = await readFile(path.join(import.meta.dirname, "../../../WORKFLOW.chat.md"), "utf8");
  const config = frontmatter(raw);
  const discordSettings = parseConfig(config, {
    DISCORD_BOT_TOKEN: "discord-token",
    DISCORD_GUILD_ID: "123456789012345678",
    DISCORD_CHANNEL_ID: "223456789012345678",
    DISCORD_BOT_USER_ID: "323456789012345678",
  });

  assert.equal(discordSettings.tracker.kind, "discord");
  assert.deepEqual(discordTrackerOptions(discordSettings).channels, ["223456789012345678"]);
  assert.ok(createTrackerClient(discordSettings) instanceof DiscordTrackerClient);
  assert.equal(
    discordSettings.agents.codex?.options.bridgeCommand,
    'env CODEX_PATH="$(command -v codex)" codex-acp',
  );
  assert.deepEqual(discordSettings.agents.codex?.options.providerConfig, {
    shell_environment_policy: { inherit: "all" },
    model_reasoning_effort: "xhigh",
    service_tier: "flex",
    model: "gpt-5.6-sol",
  });
  assert.equal(discordSettings.agents.claude?.executor, "acp");
  assert.equal(
    discordSettings.agents.claude?.options.bridgeCommand,
    'env CLAUDE_CODE_EXECUTABLE="$(command -v claude)" claude-agent-acp',
  );

  const slackConfig = structuredClone(config);
  slackConfig.tracker = { kind: "slack" };
  const slackSettings = parseConfig(slackConfig, {
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_CHANNEL_ID: "C0123456789",
    SLACK_BOT_USER_ID: "U999",
  });

  assert.equal(slackSettings.tracker.kind, "slack");
  assert.deepEqual(slackTrackerOptions(slackSettings).channels, ["C0123456789"]);
  assert.ok(createTrackerClient(slackSettings) instanceof SlackTrackerClient);

  const prose = body(raw);
  assert.match(prose, /discord_read_thread/);
  assert.match(prose, /slack_read_thread/);
  assert.notMatch(prose, /stop and ask the user to configure Linear/i);
});

test("the verified workflow hands work to a reviewer from another vendor", async () => {
  const raw = await readFile(
    path.resolve(import.meta.dirname, "../../../WORKFLOW.verified.md"),
    "utf8",
  );
  const settings = parseConfig(frontmatter(raw), {});

  assert.deepEqual(settings.tracker.activeStates, ["Todo", "In Progress", "In Review"]);
  assert.equal(settings.acceptance?.reworkState, "In Progress");
  assert.equal(settings.acceptance?.acceptedState, "Done");
  assert.equal(settings.acceptance?.checks[0]?.run, "mise run check");
  assert.equal(settings.agent.kind, "codex");
  assert.equal(settings.acceptance?.review?.agent, "claude");
  assert.match(body(raw), /move it to `In Review` again/);
});
