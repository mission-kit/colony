---
name: run-plan
description: Run the active plan continuously until it is done or blocked, picking the execution strategy automatically.
context: none
audience: user
---

# Command: /run-plan

## Goal

Run the **active plan** continuously until it is done or blocked. The agent picks the strategy (orchestrated when Task exists, in-session loop otherwise, headless `agent-kit run-plan`). Never `/git-prod` from this command.

HITL contract, exact Ask labels, numbered fallback (path 1): [hitl-gates](../skills/core/hitl-gates/SKILL.md). Full tick contract: [run-plan-tick-contract.md](../skills/core/hitl-gates/run-plan-tick-contract.md).

## Hard stops (kit failure if skipped)

1. **Never `/git-prod`.** Suggest it only after Final HANDOFF when staging is ahead of `main` (separate HITL).
2. **One to-do per tick.** Mark `in_progress` before work. Never stack the next to-do.
3. **Risk / API-limit stop.** PII, secrets, or ambiguous scope: Ask the risk labels. Quota or Task abort: revert the to-do to `pending`, HANDOFF the stop, do not reschedule or silent-inline.
4. **One Ask on the default path.** Inbox, owed-close, and landing Asks are opt-in or post-default, never pre-Ask blockers. Empty inbox: silent skip. Skip the inbox Ask inside a `/run-plan-all` per-plan Task.
5. **Exhaustion audits do not steal `/git-prod`.** Exit `3` is timeout-only and does not retroactively convert, upgrade, or rewrite a later monitor into success.

## Ask labels

| Gate | Labels |
|------|--------|
| Risk | `Continue with risk` / `Modify approach` / `Stop run` |
| Inbox (post-default) | `Analyze inbox now` / `Enqueue Fix now` / `Not now` |
| Exhaustion (post-default) | `Run review now` / `Always enable automatic` / `Not now` |
| Owed-close (post-default) | `Adopt existing monitor` / `Ack owed without review` / `Not now` |
| Pending ticket (preflight, id `ticket`) | `Read the ticket` / `Accept` / `Discard` / `Later` |

Numbered-list fallback is **path 1** when Ask questions is missing.

## Procedure

Check in first: `agent-kit queue lease` (also before each Ask and each plan-state write); `Queue lease held:` means stop and report that line; a `queue` usage message (older CLI) means skip the check. Out-of-queue run while `Queue status` is `running` or `paused`: set `held (by <plan>, <who>, <date>; was <previous>)` and restore it at the end ([tick contract](../skills/core/hitl-gates/run-plan-tick-contract.md) section 1).

1. Read HANDOFF + plan + config. Preflight API-limit stop, pending operator ticket (Ask `ticket` only while `.cursor/context/gate-exit.json` has a pending entry; inside a `/run-plan-all` Task or `--no-hitl`, list the stamps instead: [pending-ticket.md](../skills/core/hitl-gates/pending-ticket.md)), audits, unsatisfiable Claude reviewer, session-pile. Read a product-context extract when the plan points at one.
2. Next pending to-do. `force_task: true` or findings → Task. Lightweight docs-only → inline-first. Else Task or in-session.
3. Execute only that to-do. Findings-only for `review-*`. `autoRemediate` default false: no silent product fix.
   **Worktree:** branch work goes in `agent-kit worktree new --plan <plan> --todo <to-do>` (named after the to-do, never a path a live process holds; an older CLI without `worktree`: a fresh path that `agent-kit sessions --live` does not list). Build inside it, never in the main checkout. Footprint: the `wt/<plan>-<to-do>` branch, its PR (body names `<plan>:<to-do>`) and the claims tagged `--session <plan>:<to-do>` tell other sessions and machines which tick holds what.
   **Path claims:** in a shared checkout, before editing run `agent-kit claim <paths this to-do writes> --session <plan>:<to-do>` (outside Claude Code add `--pid <agent pid>`); re-run it after a long step (a silent claim goes stale after 5 min). `Claim held:` (exit 1) names the live session editing an overlapping path: do not edit it, stop and report that line. When the to-do ends (merged, blocked or stopped) run `agent-kit claim --release <same paths> --session <same tag>`. A `claim` usage message (older CLI) means skip. The tag keeps a Task worker apart from its orchestrator (same agent pid).
4. Close: plan status, HANDOFF, cadence bump, `/git-staging` on a commitable diff. Staging ready: yes requires lint evidence (or `none applicable`). Dashboard HTML: `none applicable (dashboard-CSS)` covered by plugin-ux-validation. Contract string alone without that evidence is invalid.
5. Reschedule or stop (blocker, exhausted, user stop, API limit). Never `/git-prod`.
6. **HANDOFF write lock:** wrap each HANDOFF edit (read, edit, write) in `agent-kit claim .cursor/HANDOFF.md --wait 60 --session <tag>` and `agent-kit claim --release .cursor/HANDOFF.md --session <tag>` (tag: `<plan>:<to-do>` in a tick or worker, else the command name), in the checkout that holds HANDOFF (`--cwd <path>` from a worktree; `--pid <agent pid>` outside Claude Code). `Claim held:` after the wait names the writer: no write, stop and report that line. A `claim` usage message (older CLI) means skip.

Persona chrome (`agentPersona.modes.run-plan`) after the command Ask, not instead of HITL. Default chat chrome: no cockpit emoji.
