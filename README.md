<div align="center">

<a href="https://ryanlyn.github.io/lorenz/"><img src="docs/images/lorenz-banner.png" alt="Lorenz - agent orchestration engine" width="100%"></a>

[![docs](https://img.shields.io/badge/docs-ryanlyn.github.io%2Florenz-78DCE8?style=flat-square&labelColor=2D2A2E)](https://ryanlyn.github.io/lorenz/) [![npm](https://img.shields.io/npm/v/lorenz?style=flat-square&label=npm&color=A9DC76&labelColor=2D2A2E)](https://www.npmjs.com/package/lorenz) [![license](https://img.shields.io/badge/license-Apache--2.0-AB9DF2?style=flat-square&labelColor=2D2A2E)](LICENSE) [![protocol](https://img.shields.io/badge/protocol-ACP-FC9867?style=flat-square&labelColor=2D2A2E)](https://agentclientprotocol.com/get-started/introduction) [![node](https://img.shields.io/badge/node-24%2B-FFD866?style=flat-square&labelColor=2D2A2E)](mise.toml)

</div>

Originated from [OpenAI Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/), **Lorenz** lets you declare work on a tracker (in-memory, Obsidian markdown files, Linear, Jira, Slack, Discord) and manages the dispatch, execution, and convergence of concurrent agent sessions until they reach a specified terminal state. It can verify finished work before an issue closes: your checks run, a separate agent reviews the change, and Lorenz closes the issue with the evidence attached. It is harness-agnostic through the [Agent-Client Protocol](https://agentclientprotocol.com/get-started/introduction), running agents on local machines, static SSH boxes, or (experimental) cloud-brokered VMs.

## Features

<table>
<tr>
<td width="50%" valign="top">

**[Verified completion](docs/features/acceptance.md)**<br>
Checks and an independent reviewer decide when work is done, not the agent that wrote it.

</td>
<td width="50%" valign="top">

**Bounded by default**<br>
Retries and repair rounds have limits. Work that hits one waits for a person.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Any tracker**<br>
Linear, Jira, Slack, Discord, Obsidian, local files, or in-memory.

</td>
<td width="50%" valign="top">

**Harness-agnostic**<br>
Codex, Claude, or anything that speaks the Agent-Client Protocol.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Concurrency control**<br>
Global and per-host caps, with routing labels to share one project across instances.

</td>
<td width="50%" valign="top">

**Retry and backoff**<br>
Rate-limit aware, with stall detection and automatic requeue.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Two operator views**<br>
An Ink terminal dashboard and a web dashboard over one runtime snapshot.

</td>
<td width="50%" valign="top">

**Local, SSH, or cloud workers**<br>
Disposable local boxes, static SSH hosts, or brokered VMs on demand.

</td>
</tr>
</table>

## Quickstart

Running Lorenz is as easy as:

```sh
npx lorenz WORKFLOW.md
```

The full CLI surface:

```sh
lorenz [--once] [--dry-run] [--no-tui] [--port <port>] [--logs-root <path>] [path-to-WORKFLOW.md]
lorenz runs [--issue ID] [--failed] [--cost] [--retries] [--id RUN_ID] [--limit N] [--json]
```

`--logs-root <path>` writes logs under `<path>/log/lorenz.log`. With no workflow path the CLI reads
`LORENZ_WORKFLOW`, then `./WORKFLOW.md`. See [CLI](./docs/cli.md) for every flag and command.

Runtime needs depend on the workflow: tracker credentials such as `LINEAR_API_KEY` or
`DISCORD_BOT_TOKEN`, `codex` on `PATH` for Codex
runs, a Claude ACP bridge for Claude runs, and SSH access for remote workers. See
[Getting started](./docs/getting-started.md) for the full list. Run commands from the repository
root unless a command says otherwise.

## How It Works

Lorenz polls a tracker for eligible issues, dispatches each one to a worker as a concurrent agent
session, and drives it through its run lifecycle until it reaches a terminal state, honoring
concurrency caps, retries, and rate limits along the way. The polling, dispatch, and run lifecycle
are covered in [How it works](./docs/how-it-works.md).

## Dashboards

Lorenz ships two operator views over the same runtime snapshot: an Ink terminal dashboard (TUI) and
a web dashboard served by the observability API.

**Terminal dashboard (TUI)**

![Lorenz terminal dashboard](docs/images/lorenz-tui.png)

_The flight board: every issue in the pipeline is one row in a single lane table, windowed around the cursor — a fleet of 100 concurrent agents fits any terminal._

**Web dashboard**

![Lorenz web dashboard](docs/images/lorenz-dashboard.png)

## Documentation

The published documentation site is at **[ryanlyn.github.io/lorenz](https://ryanlyn.github.io/lorenz/)**, built from [`docs/`](./docs). Start here:

- [Getting started](./docs/getting-started.md) - install, write a `WORKFLOW.md`, run your first issue.
- [How it works](./docs/how-it-works.md) - the polling, dispatch, and run lifecycle.
- [Acceptance](./docs/features/acceptance.md) - verify finished work before an issue closes.
- [Direction](./docs/roadmap/index.md) - what Lorenz is for now that agents and trackers orchestrate themselves.
- [Configuration reference](./docs/reference/configuration.md) - every front-matter key, default, and meaning.
- [Trackers](./docs/trackers/index.md) - Linear, Jira, Slack, Discord, local, and memory sources of issues.
- [CLI](./docs/cli.md) - commands, flags, and run history.

## Configuration

Configuration lives in the YAML front matter of a workflow file. The Markdown body below the front
matter is the agent session prompt, rendered as Liquid with issue-context variables. See
[Workflows](./docs/workflows.md) for the file format and a quickstart example.

### Full Reference

Every front-matter key, its type, verified default, and meaning are in the
[Configuration reference](./docs/reference/configuration.md). `workspace.root` supports `~` and
whole-value `$VAR` expansion, and `LORENZ_WORKSPACE_ROOT` overrides it at runtime.

## Trackers

The default tracker is a local Markdown board and needs no tracker credentials. The checked-in
`WORKFLOW.md` uses it. For Linear, use `WORKFLOW.linear.md` and set `LINEAR_API_KEY`; setup is in
[Linear tracker](./docs/trackers/linear.md). Jira, Slack, Discord, and memory are covered under
[Trackers](./docs/trackers/index.md).

## Workflow Prompt

The prompt body reads public issue and run fields as Liquid variables, such as
`{{ issue.identifier }}`, `{{ issue.title }}`, `{{ issue.description }}`, and `{{ attempt }}`. The
complete variable list is in the [Workflow prompt reference](./docs/reference/workflow-prompt.md).

## Skills

The `skills/` directory holds orchestration skills (`lorenz-commit`, `lorenz-push`, `lorenz-pull`,
`lorenz-land`, `lorenz-debug`) referenced by the example workflows. Lorenz installs skills into
`.lorenz/skills/` in each prepared workspace before the agent starts. See
[Skills](./docs/agents/skills.md) for how `agent.skills` and tool-pack skills are resolved.

## Observability

The terminal dashboard is a flight board: every issue in the pipeline (running, reserving,
retrying, blocked) is one row in a single lane table under a fleet status bar with throughput,
token, and rate-limit vitals, and any running agent can be narrowed into an interactive detail
card. The web dashboard exposes the same runtime snapshot over a local
HTTP server, started with `--port` or `server.port`. Routes, the WebSocket stream, and `/mcp` tool
serving are documented in [Observability](./docs/observability.md).

<details>
<summary><b>Contributing &amp; development</b></summary>

<br>

### Requirements

[mise](https://mise.jdx.dev/) manages Node 24 and pnpm 9 from `mise.toml`:

```sh
mise trust
mise install
pnpm install
```

### Run

Build, then run the CLI against a workflow file:

```sh
pnpm build
pnpm start -- WORKFLOW.md
pnpm start:once -- --dry-run --no-tui WORKFLOW.md
```

### Workspace Layout

`apps/cli` is the composition root; `packages/*` is the provider-agnostic engine;
`extensions/*` are the tracker backends; `test/` holds workspace-level tests. The layering rules
and the recipe for adding a tracker live in [Architecture](./docs/architecture.md) and the
[Source map](./docs/source-map.md).

### Testing

```sh
mise run tidy
mise run check
```

`mise run tidy` formats and applies lint fixes. `mise run check` runs typecheck, build, tests, and
lint. When running Vitest directly, rebuild first so tests exercise the current compiled packages.

### Live Tests

Live tests are opt-in and launch real CLIs or services in isolated workspaces:

```sh
pnpm test:live:codex
pnpm test:live:linear-codex
pnpm test:live:claude
pnpm test:live:ssh
```

`LORENZ_LIVE_SSH_WORKER_HOSTS` is a comma-separated list of real SSH workers. When it is unset, the
SSH live test can use disposable local workers if Docker, `ssh-keygen`, and Codex auth are
available. `LINEAR_API_KEY` is required for Linear live tests, and
`LORENZ_TS_CLAUDE_ACP_BRIDGE_COMMAND` enables the Claude live tests.

### Packaging

```sh
pnpm build
pnpm --filter @lorenz/cli pack --dry-run
```

The CLI package includes the built binary. Workspace documentation, workflow fixtures, and test
evidence stay at the workspace root.

### Compatibility Contracts

The checked-in workflow files (`WORKFLOW.md`, `WORKFLOW.local.md`, `WORKFLOW.linear.md`, `WORKFLOW.chat.md`, and `WORKFLOW.verified.md`) are executable fixtures.
`pnpm test` guards workflow docs, prompt rendering, dashboard snapshots, runtime behavior, and CLI
documentation. Update the fixture and the matching test together when the public contract changes.

</details>

## License

This project is licensed under the [Apache License 2.0](LICENSE).
