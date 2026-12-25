# Direction

What Lorenz is for, as of December 2026, and what it leaves to other tools.

## What changed

Lorenz started from OpenAI's Symphony, when running several coding agents from an issue tracker needed its own software. That part is now widely available:

- Claude Code has [subagents, agent teams, workflows and scheduled cloud tasks](https://code.claude.com/docs/en/agents).
- Linear [runs coding agents on issues itself](https://linear.app/changelog), including its own review agent.
- Symphony describes itself as a [low-key engineering preview](https://github.com/openai/symphony).

If you use one vendor's agent and one hosted tracker, those are probably the better choice for launching agents.

## What Lorenz is for

Lorenz is the part that decides whether agent work is acceptable, and that you run yourself:

- **The agent that did the work does not decide that it is done.** Lorenz runs the checks, gets an independent review, and closes the issue. See [Acceptance](../features/acceptance.md).
- **Any agent, any tracker.** One vendor's model can review another's. Agents connect over the Agent Client Protocol, and trackers are extensions.
- **Your machines.** Code and credentials stay on hosts you control: local, SSH or a worker pool.
- **Bounded.** Retries and repair rounds have limits, and work that hits a limit waits for a person.

## What it leaves alone

- Planning and splitting work inside one agent session. Agents do this well themselves now.
- Being an issue tracker, an editor or a merge queue.

## Possible next steps

None of these are started or promised.

- Verify a pull request's CI result as part of acceptance.
- Run checks in a clean checkout, so the implementer's workspace cannot influence them.
- Stop a run on a token or cost budget.
- Reattach to a live agent session after the daemon restarts.

The sections marked **Roadmap** in the [spec](../reference/spec.md) describe behavior that is specified but not shipped.
