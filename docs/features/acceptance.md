# Acceptance

An agent saying it is finished is a claim. With an `acceptance` block in `WORKFLOW.md`, Lorenz checks that claim before the issue closes: it runs your commands, asks a separate agent to review the work against the issue, sends problems back to the implementer, and closes the issue itself with the evidence attached. This page is for operators turning it on.

Acceptance is off by default. Without the block, agents close their own issues, as before.

## The lifecycle

<p align="center"><img src="../assets/diagrams/acceptance.svg" alt="acceptance lifecycle diagram" width="880" style="width:100%;max-width:880px;height:auto" /></p>

1. The agent works as usual, then moves the issue to `acceptance.state`.
2. Lorenz runs each entry in `acceptance.checks` in the issue's workspace. If any fail, the review is skipped.
3. If the checks pass and `acceptance.review` is set, Lorenz opens a new agent session with no tracker tools and none of the implementer's conversation. It gets the issue and the workspace, and returns a verdict.
4. On a rejection, Lorenz moves the issue to `acceptance.rework_state` and gives the implementer the failing output and findings as its next turn, in the same session.
5. On acceptance, Lorenz posts a comment with the evidence and moves the issue to `acceptance.accepted_state`.
6. After `acceptance.max_rounds` rejections, Lorenz posts the evidence and parks the issue. Moving it to a different active state gives it a fresh budget.

## Turn it on

```yaml
trackers:
  local:
    provider: local
    active_states: [Todo, In Progress]
    terminal_states: [Done, Cancelled]
agent:
  kind: codex
acceptance:
  state: In Review
  accepted_state: Done
  checks:
    - name: tests
      run: pnpm test
  review:
    agent: claude
```

[`WORKFLOW.verified.md`](https://github.com/ryanlyn/lorenz/blob/main/WORKFLOW.verified.md) is a complete example. Tell the agent in the prompt to move the issue to the handoff state, not to the final one. If your board has no matching state, add one: Linear and Jira need `acceptance.state`, `rework_state` and `accepted_state` to exist, and Jira needs a transition between them.

| Key | Default | Meaning |
| --- | --- | --- |
| `acceptance.state` | required | State an agent moves the issue to when it believes the work is done. Added to `active_states` for you. |
| `acceptance.accepted_state` | required | State Lorenz moves verified work to. It must not be active. Use a terminal state, or something like `Human Review` to keep a person as the last step. |
| `acceptance.rework_state` | `In Progress` if active, else the first other active state | State a rejected issue returns to. |
| `acceptance.max_rounds` | `3` | Verification rounds before the issue is parked for a person. |
| `acceptance.checks[].run` | required | Shell command, run with `bash` in the workspace, on the worker that holds it. Exit code `0` passes. |
| `acceptance.checks[].name` | first line of `run` | Label used in evidence. |
| `acceptance.checks[].timeout_ms` | `600000` | A check that runs longer fails. |
| `acceptance.review` | off | `review:` with nothing under it turns the review on with defaults. |
| `acceptance.review.agent` | the issue's own agent kind | Which `agents.<kind>` record reviews. |
| `acceptance.review.instructions` | none | Extra guidance for the reviewer. |

You need at least one check or a review. Acceptance requires `workspace.isolation: per-agent` and `agent.ensemble_size: 1`, and a tracker that can change issue state. All six built-in trackers can.

## Choosing checks and a reviewer

Put everything a command can decide into `checks`. Checks are cheap, repeatable and cannot be argued with. Use the review for what a command cannot decide: whether the change does what the issue asked, and whether a test was weakened to make it pass.

Pick a reviewer from a different vendor than the implementer when you can, so the two are less likely to miss the same thing. A Claude reviewer with the default `defaultMode: dontAsk` can read the workspace, but it can run only the commands your `provider_config.permissions` allow.

A 2026 study of coding-agent harnesses found that review by a separate critic had the best balance of accuracy and cost among the verification designs it compared: [Rethinking Verification in Agent Harnesses](https://arxiv.org/abs/2610.34577). Those are benchmark results, not measurements of Lorenz.

## Reading the evidence

The comment Lorenz posts looks like this:

```text
Lorenz acceptance: passed on round 3 of 3.

Revision: fc3d128c3c64 plus uncommitted changes

Checks:
- pass: splits on commas (exit 0, 0.0s)

Review by reviewer: accept. Empty input returns an empty list.
```

The same evidence is in `lorenz runs --id <run-id>`, in the `acceptance` field of the [HTTP API](../reference/http-api.md), and as steps in the trace view. Reviewer tokens count toward the run's usage.

## What it does and does not guarantee

- **It fails closed.** A reviewer that errors, gives no readable verdict after one reminder, or alters existing files does not produce an acceptance. The run fails and retries under `agent.max_retry_attempts`.
- **People win.** If someone moves the issue while it is being verified, Lorenz drops its result and follows the person.
- **The mounted tracker tools refuse to move an issue to the accepted state.** This stops an honest agent from closing early. It is not a sandbox. An agent holding `linear_graphql`, its own tracker credentials, or shell access to a local board directory can still change the state directly.
- **Checks run against the workspace, which the implementer controls.** An agent can edit a test that a check runs. The reviewer is told to look for that. For a stronger guarantee, call a script that lives outside the workspace.
- **It does not merge.** Acceptance covers the workspace and the issue. Pushing, CI and merging remain with your prompt and your repository rules.

## See also

- [Agent orchestrator](../agent-orchestrator.md) - retries, exhaustion and reconciliation
- [Configuration](../reference/configuration.md#acceptance) - the key reference
- [Run history](run-history.md) - finding a run and its evidence
- [Security](../security.md) - the trust boundary
