# DevForge agent routing

Use the project roles in `.codex/agents/` for delegated work. Keep each assignment scoped to one task.

| Role | Model | Effort | Scope |
| --- | --- | --- | --- |
| `planner` | `gpt-6.2-astra` | `ultra` | Read-only architecture and implementation planning |
| `reviewer` | `gpt-6.2-astra` | `ultra` | Independent read-only review |
| `engineer` | `gpt-6.2-sol` | `high` | Scoped implementation, debugging, and tests |
| `mechanical` | `gpt-6-luna` | `low` | Bounded read-only checks and extraction |

- Prefer deterministic scripts for mechanical checks with exact criteria.
- Start the planner and reviewer in separate sessions. Give the reviewer fresh context with the requirements and evidence under review.
- Only the coordinating agent assigns work. Subagents perform their own tasks and return findings to the coordinator.
- Record the role, task, outcome, and model and reasoning effort observed in child session metadata. Report any missing runtime evidence.
- If a required role, model, or effort is unavailable, pause the affected work and request approval for a separate session or an alternative.
