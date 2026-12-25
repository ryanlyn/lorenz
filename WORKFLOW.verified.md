---
# One agent implements, Lorenz verifies, and only Lorenz closes the issue.
# See docs/features/acceptance.md.
tracker:
  kind: local
trackers:
  local:
    provider: local
    path: .lorenz/local/lorenz
    active_states:
      - Todo
      - In Progress
    terminal_states:
      - Done
      - Cancelled
polling:
  interval_ms: 5000
workspace:
  root: ~/dev/lorenz-workspaces
hooks:
  after_create: |
    set -euo pipefail
    git clone --depth 1 https://github.com/ryanlyn/lorenz .
    if command -v mise >/dev/null 2>&1; then
      mise trust
      mise exec -- pnpm install --frozen-lockfile
    fi
agent:
  kind: codex
  max_concurrent_agents: 4
  max_retry_attempts: 3
acceptance:
  state: In Review
  accepted_state: Done
  max_rounds: 3
  checks:
    - name: repository checks
      run: mise run check
      timeout_ms: 1800000
  review:
    agent: claude # a different vendor from agent.kind, so the two do not share blind spots
---

You are working on `{{ issue.identifier }}`: {{ issue.title }}
{% if attempt %}
This is retry {{ attempt }}. Earlier work is still in this workspace. Read the issue comments and `git status` before you change anything.
{% endif %}
Current status: {{ issue.state }}

{{ issue.description }}

1. Move the issue to `In Progress`.
2. Reproduce the problem or pin down the requirement before you change code.
3. Make the smallest change that satisfies the issue, with a test that fails without it.
4. Commit to a branch named after the issue.
5. Move the issue to `In Review`.

Moving to `In Review` asks Lorenz to verify the work. It runs the repository checks and has a separate agent review the change against the issue. If either finds a problem you get the evidence back and the issue returns to `In Progress`. Fix the cause and move it to `In Review` again. Only Lorenz moves an issue to `Done`.

If something outside your control blocks you, leave a comment that says what you need and stop.
