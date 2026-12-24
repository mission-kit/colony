---
name: cursor-update-awareness
description: Run an opt-in advisory check for Grok Build updates against the native audit inventory.
context: none
audience: meta
---

# Command: /cursor-update-awareness

## Goal

Run an **opt-in advisory** check for Grok Build updates (the Grok Build release feed + the native audit inventory), then route **confirmed** gaps into the existing conveyor with HITL. Never apply kit/IDE changes. Never auto-create Field Reports or public issues. The command and file names keep "cursor" until 7.0.

**Detection source ADR:** `.cursor/memory/decisions/2026-08-01_cursor-update-detection-source.md` (release feed fetch primary, amended 2026-12-06 to the Grok Build feed; sessionStart = delivery; readiness = optional storage only).

## When to Use

- After a Grok Build upgrade or when the `cursorUpdateCheck.enabled` sessionStart nudge mentions gaps
- When reviewing whether Agent Kit should adopt a new Grok Build surface (hooks, MCP, skills, commands, SDK)
- Before `/backlog-add` or `/dogfood` for Grok Build integration work

## Hard stops

1. **Check ≠ apply.** CLI and this command only report. No silent rewrite of `.cursor/`, no Marketplace submit, no native-audit version-prose refresh (owned by parked `submit-cursor-marketplace`).
2. **No auto Field Reports** and no auto GitHub issues.
3. **Lane separation:** `/dogfood` stays factory vs consumer aware (ADR `2026-07-31_dogfood-factory-consumer-lanes.md`). Do not write consumer notes into factory `dogfood/` without an explicit operator bridge.
4. **HITL before enqueue.** Confirmed gaps go through Ask → `/backlog-add` or Ask → `/dogfood`, never silent backlog rows.
5. **Never `/git-prod`.**

## Check-only (CLI)

```bash
agent-kit cursor-awareness --check [--cwd <path>] [--json] [--respect-prefs] [--stamp] [--offline]
```

- Fetches the Grok Build latest version from `https://x.ai/cli/unified/latest` (a plain `X.Y.Z` body; override via `cursorUpdateCheck.changelogUrl`) unless `--offline`. A body that is not one version is `status: error`, never a guess. When the version is new, it also reads that version's release notes (`https://x.ai/cli/changelogs/<version>.external.md`) and checks the feature names under `## Features` against the inventory; a notes failure is `info`. cursor.com/changelog is no longer read.
- Baseline: `lastSeenCursorVersion` counts only with `feed: "grok-build"`. A baseline stored by the former Cursor check (3.x) is discarded (gap `changelog-baseline-reset`, `info`) and the next stamp starts a Grok Build baseline.
- Inventory: the Cursor-native audit and the Cursor 3 feature map ship inside the CLI package, so the check runs in any project. A checkout that carries its own `docs/` copy (the kit factory) wins: the CLI walks up from `--cwd` (default `process.cwd()`) and stops at the first `.git` root. `--json` reports `inventorySource` (`repo` or `package`).
- Diffs against that inventory (open Action items, refresh staleness) and validates the feature map beside it. Open Action items read from the packaged copy are kit-owned: reported as `info` with route `none`.
- If the packaged copy is missing (broken or partial install), the result is `status: error` with a hint to reinstall or update the CLI.
- Prefs in `.cursor/context/config.json` under `cursorUpdateCheck` (`enabled` default `false`, `intervalDays`, `lastSeenCursorVersion`, `feed`). Distinct from kit `updateCheck`.
- `applyRecommended` and `fieldReportRecommended` are always `false`.

## What to Do

1. **Run the check** (prefer CLI JSON):
   ```bash
   agent-kit cursor-awareness --check --json
   ```
   Fallback: inventory-only `agent-kit cursor-awareness --check --offline --json`.

2. **Summarize gaps** for the operator (id, severity, evidence, suggestedRoute). If status is `current` or `skipped-*`, report and stop.

3. **Confirm routing via Ask questions** (chat numbered-list fallback). One question:

   > Grok Build awareness found N advisory gap(s). Route confirmed work?

   Options (labels exact):
   - `Enqueue via /backlog-add`
   - `File /dogfood note`
   - `Not now`

4. **Handlers:**
   - `Enqueue via /backlog-add`: hand off to `/backlog-add` with a goal summarizing the confirmed gaps (Broad Intake + write Ask still apply). Do not activate or run the new plan.
   - `File /dogfood note`: hand off to `/dogfood` with a hygiene-stripped topic/summary. Respect factory vs consumer lane.
   - `Not now` / skipped: stop. Optionally offer enabling `cursorUpdateCheck.enabled` for future sessionStart nudges (do not mutate config without Ask).

5. **Out of scope:** refreshing Marketplace plugin version prose; kit self-release (`/update` / `updateCheck`); auto-remediation of product code.

## Related

- Kit consumer autoupdate (separate): `/update`, ADR `2026-07-27_consumer-autoupdate-check-opt-in.md`
- Dogfood ingest: `/dogfood`, ADR `2026-07-31_dogfood-ingest-contract.md`
- Triage residuals path: `/plan-review-triage` → Write residuals → `/backlog-add`
