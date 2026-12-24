// Native Mission Control views (center tabs): Mission, Plans, Queue and Flight Log. They
// render the kit server's snapshot (./snapshot.ts, live over SSE) and turn its copy-only
// actions into real ones through the cockpit host: a driver run of the active plan, the
// queue runner or an interactive vendor CLI in a terminal tab (a saved chat resumed
// included), opening a plan or file.
// Nothing here runs /git-prod or any production promotion.
import { type ChatSession, type CommandRow, h } from "./api";
import { composePrompt } from "./launchctx";
import type { RunControls } from "./agent";
import { ChatGroups } from "./chatgroups";
import { chats } from "./chats";
import { pendingGates } from "./gates";
import { missionState, runState } from "./drivermotion";
import { crossfade, icon, type IconKind, oneShot, stateChanged, stateMark } from "./icons";
import { gateCard, triageChip } from "./inbox";
import { elapsed, type KitRun, type Launch, kitRuns, launches, mergeRuns } from "./launches";
import { type Readiness, READINESS_FILE, type ReadinessCheck, readiness } from "./readiness";
import { liveQueueRun, liveRun, type QueueState, queuePosition, type Run, runLabel, runs } from "./runs";
import { type J, type McPlan, obj, snapshot, str } from "./snapshot";
import { planCrudButton } from "./planmenu";
import { type CardButton, cardButtons, type CardRun } from "./missioncard";
import { planActions, planFileError } from "./plancrud";
import type { DriverChat } from "./driverchat";
import { inlineMd, plainMd, prose } from "./transcript";
import { ago, btn, bytes, card, cardHeader, type CheckTone, checkChip, chip, empty, emptyCta, iconBtn, lifecycleChip, metaRow, pill, rerender, type Step, stepbar, stepper, type Tone } from "./ui";

export interface CockpitHost {
  status(msg: string): void;
  openRepoFile(rel: string): void;
  /** Driver run of the folder's active plan (opens its agent tab). */
  runPlan(): Promise<unknown>;
  /** Stop driver run `runId`: at its open gate (`{"type":"stop"}`), after the current tick
   *  (driver protocol 1.5.0 `stop_after_tick`), or kill it after a confirmation. */
  stopRun(runId: number, how: "gate" | "after-tick" | "kill"): Promise<unknown>;
  /** The queue lightbox (agent.ts openQueueDialog), whose Start runs `agent-kit run-plan-all`:
   *  a driver run (gates in the Inbox) or, on an engine without its driver mode, a terminal
   *  tab. Needs no stored queue. */
  runQueue(): Promise<unknown>;
  /** The vendor CLI in a terminal tab; `prompt` is one allowlisted kit slash command, with
   *  its context. Launches on the click; `/git-prod`, `/kit-prod` and a `project` row
   *  (`o.project`) confirm first (launchctx.ts `needsConfirm`). */
  interactive(prompt?: string, why?: string, o?: { project?: boolean }): Promise<unknown>;
  /** `.cursor/scripts/plan-external-review.sh --reap-audit-sessions` in a terminal tab of the
   *  folder, after a confirmation (a fixed argv, nothing from the snapshot). */
  reapAuditSessions(): Promise<unknown>;
  /** Run catalog command `name` with context: its catalog row's `context` picks the composer
   *  (goal typed inline, plan picked, branch from git), then `interactive`. */
  launch(cmd: string | CommandRow, why?: string, prefill?: string): Promise<unknown>;
  /** `claude --resume <id>` in a terminal tab labelled `title`, or focus its open tab. */
  resumeChat(id: string, title: string): Promise<unknown>;
  showTab(id: string): void;
  focusRun(runId: number): void;
  copy(text: string, what: string): void;
  /** The opened folder (launches in other folders do not move its Mission view). */
  workspaceRoot(): string;
  /** `agent-kit install` in a bottom terminal tab, after a confirmation (it asks its own questions there). */
  installKit(): Promise<unknown>;
  /** Start (or reach) the folder's Mission Control server again and reconnect the feed. */
  retryMc(): void;
  /** The server log, when Colony knows where it is ("" otherwise). */
  mcLogPath(): string;
  /** Follow the server log in a bottom terminal tab (`tail -F`). */
  showMcLog(): void;
}

/** Base: a scrollable center view that re-renders on snapshot or run changes while shown. */
export abstract class View {
  readonly el: HTMLElement;
  protected body = h("div", { class: "cv-body" });
  private dirty = true;
  visible = false;

  constructor(protected host: CockpitHost, cls: string) {
    this.el = h("div", { class: `cv ${cls}` }, this.body);
    snapshot.on((why) => why === "data" && this.invalidate());
    runs.on((c) => (c.kind === "state" || c.kind === "gate" || (c.kind === "event" && c.ev.type === "tick_end")) && this.invalidate());
  }

  invalidate() {
    this.dirty = true;
    if (this.visible) this.flush();
  }

  /** Force the next show to render (e.g. after a folder switch). */
  get isDirty() {
    return this.dirty;
  }

  show() {
    this.visible = true;
    this.flush();
  }

  hide() {
    this.visible = false;
  }

  /**
   * Re-render now, unless the operator is typing in a field this view rebuilds (then on
   * blur). A field the view keeps across renders (`keepsFocus`) does not hold the view
   * back: it is re-attached and gets its focus back.
   */
  flush(force = false) {
    if (!this.dirty) return;
    const a = document.activeElement as HTMLElement | null;
    const field = a && this.el.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) ? a : null;
    const kept = !!field && this.keepsFocus(field);
    if (!force && field && !kept) {
      field.addEventListener("blur", () => this.flush(), { once: true });
      return;
    }
    this.dirty = false;
    const sel = kept && field instanceof HTMLInputElement ? [field.selectionStart, field.selectionEnd] : null;
    rerender(this.el, () => this.body.replaceChildren(...this.render()));
    if (kept && field && field.isConnected && document.activeElement !== field) {
      field.focus({ preventScroll: true });
      try {
        if (sel && field instanceof HTMLInputElement) field.setSelectionRange(sel[0], sel[1]);
      } catch {
        /* number inputs have no selection */
      }
    }
  }

  /** Form fields that survive a re-render (the same node is re-attached). */
  protected keepsFocus(_el: HTMLElement): boolean {
    return false;
  }

  protected abstract render(): Node[];

  protected noData(): Node[] | null {
    if (snapshot.data) return null;
    const f = snapshot.feed;
    const log = this.host.mcLogPath();
    return [
      emptyCta({
        icon: "monitor",
        headline: f.error ? "Mission Control data unavailable" : "Waiting for the Mission Control server…",
        support: f.error || `Colony started the kit's server for this folder (${f.detail}); its first snapshot has not arrived yet.`,
        actions: [
          { label: "Retry", onClick: () => this.host.retryMc(), act: "mc-retry", title: "Start or reach the server again and reconnect the live feed" },
          ...(log ? [{ label: "Show server log", onClick: () => this.host.showMcLog(), act: "mc-log", title: `tail -F ${log} in a terminal tab` }] : []),
        ],
      }),
    ];
  }
}

type Todo = { id: string; content: string } | null;

/** Mission status of the dashboard's nowStatusMeta(): label, pill tone and mark. */
function statusMeta(status: string): [string, Tone, string] {
  if (status === "executing") return ["Executing", "running", "\u25B6"]; // now-status-executing is green
  if (status === "awaiting_user") return ["Awaiting", "awaiting", "\u23EF"];
  if (status === "completed") return ["Completed", "completed", "\u2713"];
  return ["Idle", "idle", "\u25CB"];
}

/**
 * Previous / current / next steps as the dashboard's renderNowStepper() words them; a
 * completed mission shows its renderNowCompletedStepper(): Final step, then Next (up).
 */
function missionSteps(prev: Todo, cur: Todo, next: Todo, o: { status: string; planDone: boolean; nextUpPlan: string; done: number; total: number }): Step[] {
  if (o.status === "completed") {
    const count = o.total > 0 ? `${Math.min(o.done, o.total)} of ${o.total} steps done` : "no steps recorded";
    const last = cur ?? prev;
    return [
      { label: "Final step", todo: last, text: "Plan complete", mark: "\u2713", state: "done", cls: "now-step-final now-step-done" },
      o.nextUpPlan
        ? { label: "Next up", text: `${planName(o.nextUpPlan)} (next plan in the run queue)`, mark: "\u25CB", state: "pending", cls: "now-step-next" }
        : { label: "Next", text: `None: mission complete (${count})`, mark: "\u2014", state: "empty", cls: "now-step-next now-step-terminal" },
    ];
  }
  const live = statusMeta(o.status)[2];
  const mark = o.planDone ? "\u2713" : o.status === "executing" || o.status === "awaiting_user" ? live : "\u25B6";
  const awaiting = o.status === "awaiting_user";
  return [
    { label: "Previous", todo: prev, text: "None \u2014 first step", mark: prev ? "\u2713" : "\u25CB", state: prev ? "done" : "empty", cls: "now-step-previous" },
    {
      label: "Current",
      todo: cur,
      text: o.planDone ? "Plan complete" : awaiting ? "Awaiting user decision" : "\u2014",
      mark,
      state: o.planDone ? "done" : cur ? "current" : "empty",
      cls: `now-step-current${o.planDone ? " now-step-done" : ""}`,
    },
    {
      label: o.planDone && o.nextUpPlan ? "Next up" : "Next",
      todo: next,
      text: o.planDone ? (o.nextUpPlan ? `${planName(o.nextUpPlan)} (next plan in the run queue)` : "None \u2014 plan complete") : awaiting ? "Awaiting user decision" : "None \u2014 last step",
      mark: "\u25CB",
      state: next ? "pending" : "empty",
      cls: "now-step-next",
    },
  ];
}

/** Total and current-step time of the active plan (dashboard now-meta timing). */
function timing(now: J): string {
  const started = str(now.timingStartedAt);
  if (!started || Number.isNaN(Date.parse(started))) return "";
  const frozen = str(now.timingFrozenAt);
  if (frozen) return `${typeof now.totalElapsedMs === "number" ? fmtMs(now.totalElapsedMs) : elapsed(started)} total (stopped)`;
  const stage = str(now.currentStageStartedAt);
  return `${elapsed(started)} total${stage && stage !== started ? ` \u00b7 ${elapsed(stage)} this step` : ""}`;
}
const fmtMs = (ms: number) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.floor(ms / 60000)}m` : `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`);

/** Flight Log entry kinds with their own color (dashboard flight-log-kind-*). */
const flKind = (k: string) => (k === "ok" || k === "warning" ? k : k === "advice" || k === "prompt" ? "advice" : "residual");

const KIND_LABEL: Record<Launch["kind"], string> = { driver: "run-plan", interactive: "interactive", queue: "run-plan-all" };
const KIND_ICON: Record<Launch["kind"], IconKind> = { driver: "play", interactive: "terminals", queue: "queue" };
const planName = (f: string) => f.replace(/\.plan\.md$/, "");
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A launch's state pill, crossfading in on a state change (ADR point 5). `still`: no motion
 *  on the mark, when the card already shows a loop (ADR point 2). `where`: the surface, so each
 *  copy of the same launch tracks its own change. */
function stateChip(l: Launch, where: string, still = false): HTMLElement {
  const key = `${where}:${l.tabId}`;
  if (l.state === "starting") return crossfade(pill(l.state, "backlog", stateMark("run", "starting", { still: true })), key, "starting");
  const st = runState({ gate: l.state === "gate", running: l.state === "running", exitCode: l.exitCode, reason: l.reason });
  const mark = stateMark("run", st, { key: `launch:${l.tabId}`, still });
  const exit = `exit ${l.exitCode ?? "signal"}`;
  // A stop by request is a clean end at a tick boundary, not a failure (driver protocol 1.5.0).
  const [label, tone]: [string, Tone] = st === "gate" ? ["Awaiting gate", "awaiting"] : st === "running" ? ["Running", "running"] : st === "stopped" ? [`Stopped · ${exit}`, "idle"] : st === "done" ? ["Ended · exit 0", "completed"] : [`Ended · ${exit}`, "failed"];
  const p = pill(label, tone, mark);
  return crossfade(p, key, st);
}

/** One Colony launch (driver run or agent terminal tab); a click focuses its tab. */
function launchRow(l: Launch, kit: KitRun | undefined, host: CockpitHost): HTMLElement {
  const gateTip = l.gate ? `\nopen gate ${l.gate}${l.runId !== undefined ? "" : " (seen in the terminal output)"}` : "";
  const name = l.plan ? planName(l.plan) : l.queue ? queueText(l.queue) : l.kind === "interactive" ? "no plan" : "HANDOFF plan";
  const row = h(
    "div",
    { class: "row click run-row", title: `${name}\n${l.label} · ${l.root}${gateTip}${kit ? `\nkit reports: ${kit.label}` : ""}` },
    stateChip(l, "launch-row"),
    // The one flexible field: the name ellipsizes (full text in the row title); the fields
    // after it drop whole by card width (container queries in styles.css), never cut.
    h("span", { class: "grow ellipsis run-name" }, h("strong", {}, name)),
    ...(kit ? [chip("kit sees it", "chip-done run-kit")] : []),
    h(
      "span",
      { class: "run-meta mono", title: `${KIND_LABEL[l.kind]} · ${l.backend} · started ${l.startedAt}` },
      h("span", { class: "run-kind" }, icon(KIND_ICON[l.kind], "btn-icon"), KIND_LABEL[l.kind]),
      h("span", { class: "run-backend" }, l.backend),
      h("span", { class: "run-clock" }, clock(l.startedAt)),
      h("span", { class: "run-elapsed" }, elapsed(l.startedAt)),
      ...(l.tokens ? [h("span", { class: `run-tokens${l.tokens.over ? " over" : ""}`, title: l.tokens.text }, l.tokens.short)] : []),
    ),
  );
  row.dataset.launch = l.tabId;
  row.dataset.state = l.state;
  row.dataset.plan = l.plan;
  if (l.queue) row.dataset.queueCursor = String(l.queue.cursor ?? "");
  row.addEventListener("click", () => (l.runId !== undefined ? host.focusRun(l.runId) : host.showTab(l.tabId)));
  return row;
}

/** A queue plan is finished when its outcome or its lifecycle says completed (a deferred or
 *  blocked plan behind the cursor is passed, not done: no green check for it). */
function finished(q: J, file: string): boolean {
  if (String(q.outcomes?.[file] ?? "") === "completed") return true;
  return snapshot.plans().find((p) => p.file === file)?.lifecycle === "completed";
}

/** Run queue is the primary action only when the queue can move: not held, cursor inside the
 *  queue, and some plan from the cursor on without an outcome yet. */
function queueRunnable(q: J, queue: string[], cursor: number, held: boolean): boolean {
  if (held || !queue.length || cursor >= queue.length) return false;
  return queue.slice(Math.max(cursor, 0)).some((f) => !q.outcomes?.[f]);
}

/** Why the active plan cannot be cancelled now: a live driver run, or a terminal tab on a plan, in `root`. */
function runBusy(root: string): string {
  const r = liveRun(root);
  if (r) return `${r.command === "run-plan-all" ? "Queue run" : "Run"} #${r.id} is going in this folder`;
  const t = launches.list().find((l) => l.root === root && l.state !== "ended" && l.runId === undefined && (l.kind === "queue" || !!l.plan));
  return t ? `${t.label} is going in a terminal tab` : "";
}

/** `queue 2/8 · <current plan>` for a driver queue run. */
function queueText(q: QueueState): string {
  return `queue ${queuePosition(q)}${q.current ? ` · ${planName(q.current)}` : ""}`;
}

/**
 * The queue as Mission and the Queue view show it: the list from the snapshot, the cursor
 * and status from the live `run-plan-all` driver run when there is one (its `queue_state`
 * events), else from the snapshot. Both are read-only projections of HANDOFF.
 */
function queueNow(root: string): { q: J; queue: string[]; cursor: number; hold: { plan: string; inQueue: boolean } | null; live: Run | null } {
  const q = snapshot.runQueue;
  const queue: string[] = Array.isArray(q.queue) ? q.queue.map(String) : [];
  const live = liveQueueRun(root);
  const lq = live?.queue && live.queue.total > 0 ? live.queue : null;
  const cursor = lq ? (lq.cursor ?? -1) : typeof q.cursor === "number" ? q.cursor : -1;
  const held = lq?.status?.toLowerCase() === "held";
  const active = snapshot.activePlanFile;
  const hold = held ? { plan: active, inQueue: queue.includes(active) } : lq && lq.status?.toLowerCase() !== "running" ? null : queueHold(q, queue, cursor);
  return { q, queue, cursor, hold, live };
}

/** The live queue run: position, current plan, status, its open gate; a click opens it. The
 *  queue pill crossfades on held / run, the gate pill as a gate opens (ADR point 5); `where`:
 *  the view that draws it (Mission or Queue). */
function liveQueueNote(live: Run, host: CockpitHost, where: string): HTMLElement {
  const q = live.queue;
  const held = q?.status?.toLowerCase() === "held";
  const key = `${where}-queue-live:${live.id}`;
  // Tracked while no gate is open too, so the next gate's pill fades in as it appears.
  const gateNew = stateChanged(`fade:${key}:gate`, live.gate?.askId ?? "");
  const gate = live.gate ? pill(`Gate ${live.gate.askId}`, "awaiting", stateMark("run", "gate", { still: true })) : null;
  if (gate && gateNew) oneShot(gate, "state-fade");
  const note = h(
    "div",
    { class: "launch-pending click queue-live", title: "Open its tab" },
    crossfade(held ? pill("Queue held", "awaiting", stateMark("queue", "held")) : pill("Queue run", "running", stateMark("queue", "running", { still: true })), key, held ? "held" : "running"),
    ...(gate ? [gate] : []),
    h("span", { class: "grow" }, `#${live.id} · ${live.backend} · ${q ? `${queueText(q)}${q.status ? ` · ${q.status}` : ""}` : "waiting for the first queue_state"} · started ${clock(live.startedAt)} (${elapsed(live.startedAt)})${live.gate ? " · answer it in the Inbox" : ""}`),
  );
  note.dataset.run = String(live.id);
  note.dataset.cursor = String(q?.cursor ?? "");
  note.dataset.status = q?.status ?? "";
  note.addEventListener("click", () => host.focusRun(live.id));
  return note;
}

export const RUN_QUEUE_TIP = "agent-kit run-plan-all: resumes the HANDOFF queue, or proposes one from the active plan and the backlog and asks you to confirm it (queue-confirm). An agent run whose gates reach the Inbox (engine driver protocol 1.2.0 or newer), else a terminal tab";

function runQueueBtn(host: CockpitHost, cls: string, title = RUN_QUEUE_TIP): HTMLButtonElement {
  return iconBtn("queue", "Run queue", () => void host.runQueue(), { class: cls, "data-act": "run-queue", title });
}

const CHAT_SOURCE: Record<ChatSession["titleSource"], string> = { custom: "name you set", ai: "title from Claude Code", "first-prompt": "first prompt", none: "no title" };
const CHATS_SHOWN = 8;

/** One saved chat; a click (or Resume) opens it again in a terminal tab. */
function chatRow(c: ChatSession, host: CockpitHost): HTMLElement {
  const title = c.title || "Untitled chat";
  const saved = new Date(c.modified).toISOString();
  const resume = () => void host.resumeChat(c.id, c.title);
  const row = h(
    "div",
    { class: "row click chat-row", title: `${title} (${CHAT_SOURCE[c.titleSource]})\nsession ${c.id} · ${bytes(c.sizeBytes)} · saved ${saved}\nclaude --resume ${c.id}` },
    h("span", { class: "grow ellipsis" }, c.title ? h("strong", {}, title) : h("span", { class: "dim" }, title)),
    h("span", { class: "run-meta mono" }, h("span", { class: "chat-age" }, ago(saved)), h("span", { class: "chat-id" }, c.id.slice(0, 8))),
    btn("Resume", resume, { class: "link", "data-act": "resume" }),
  );
  row.dataset.chat = c.id;
  row.dataset.source = c.titleSource;
  row.addEventListener("click", (ev) => !(ev.target as HTMLElement).closest("button") && resume());
  return row;
}

/**
 * The queue is held when HANDOFF names another plan than the queue cursor while the queue
 * status still says running: a run outside the queue took HANDOFF over.
 */
function queueHold(q: Record<string, unknown>, queue: string[], cursor: number): { plan: string; inQueue: boolean } | null {
  const active = snapshot.activePlanFile;
  if (cursor < 0 || cursor >= queue.length || !active || queue[cursor] === active || !/\brunning\b/i.test(str(q.status))) return null;
  return { plan: active, inQueue: queue.includes(active) };
}

function holdText(hold: { plan: string; inQueue: boolean }, cursorPlan: string): string {
  return hold.inQueue
    ? `HANDOFF is on ${planName(hold.plan)} while the queue cursor still points at ${planName(cursorPlan)}.`
    : `Held by an out-of-queue run: HANDOFF is on ${planName(hold.plan)}, not on the queue cursor ${planName(cursorPlan)}.`;
}

// ---- Plan actions --------------------------------------------------------------------
// The kit plans through slash commands only (/start-project, /backlog-add, /backlog-edit):
// these open the agent interactively with one of them, after a confirmation.
export const NEW_PLAN_WHY = "/start-project turns what you tell it into a plan with to-dos, with two confirmations before it writes the plan and makes it active.";
export const BACKLOG_ADD_WHY = "/backlog-add writes a new plan with to-dos and lists it under the HANDOFF backlog, without activating it.";

/** A surface's own text as the goal of a goal command (Flight Log fix prompt, Skills create
 *  prompt): `/name <text>` straight to the agent, newlines kept; text Rust would refuse (over
 *  4096 bytes, a control character) gets a status line and the Copy beside it stays. */
export function launchGoal(host: CockpitHost, name: string, text: string, why: string): Promise<unknown> {
  const c = composePrompt(name, "goal", text);
  if ("error" in c) {
    host.status(`${c.error}: use Copy instead`);
    return Promise.resolve();
  }
  return host.interactive(c.prompt, why);
}
export const NEW_PLAN_TIP = "/start-project in your agent, interactively: a new active plan";
export const BACKLOG_ADD_TIP = "/backlog-add in your agent, interactively: a new plan in the backlog, not activated";

function newPlanBtn(host: CockpitHost, cls = "status-bar-btn"): HTMLButtonElement {
  return iconBtn("plans", "New plan", () => void host.launch("start-project", NEW_PLAN_WHY), { class: cls, "data-act": "new-plan", title: NEW_PLAN_TIP });
}

function backlogAddBtn(host: CockpitHost, cls = "status-bar-btn"): HTMLButtonElement {
  return btn("Add to backlog", () => void host.launch("backlog-add", BACKLOG_ADD_WHY), { class: cls, "data-act": "backlog-add", title: BACKLOG_ADD_TIP });
}

/**
 * No run-plan-all queue. Run queue (the Mission hero, the Queue view's header) makes one the
 * kit's way: agent-kit run-plan-all proposes it and asks queue-confirm, so no action here.
 */
function noQueue(compact: boolean): HTMLElement {
  // In a Mission cell (compact) the card header already carries the icon.
  return emptyCta({
    ...(compact ? {} : { icon: "queue" as const }),
    headline: "No run-plan-all queue",
    support: `HANDOFF has no queue. Run queue${compact ? " in Current mission" : ""} proposes one from the active plan and the backlog and asks you to confirm it before it writes HANDOFF.`,
    compact,
  });
}

// ---- First run -----------------------------------------------------------------------
/** Readiness status -> check chip tone and label (readiness.json status vocabulary). */
const CHECK_STATUS: Record<ReadinessCheck["status"], [CheckTone, string]> = {
  ready: ["ok", "ready"],
  auto_fix: ["todo", "safe fix"],
  needs_choice: ["todo", "needs your choice"],
  manual: ["manual", "manual"],
  blocked: ["fail", "blocked"],
};

const ONBOARD = "/agent-kit-onboard";
const ONBOARD_WHY = "/agent-kit-onboard runs agent-kit doctor, applies only safe local fixes and asks you before anything else (CI/CD, hooks, remotes and scaffold always wait for your answer).";
const KIT_INSTALL = "npx @dadado/agent-kit-cli@latest install";

/** First-run state of the opened folder: what the Mission view puts first. */
type FirstRun = { kind: "no-kit" } | { kind: "no-report"; error: string } | { kind: "unresolved"; r: Readiness };

function firstRunState(): FirstRun | null {
  if (!readiness.loaded) return null;
  if (!readiness.kit) return { kind: "no-kit" };
  if (!readiness.report) return { kind: "no-report", error: readiness.error };
  return readiness.report.unresolved.length ? { kind: "unresolved", r: readiness.report } : null;
}

/** One mission of the list: marker, title (and detail), status chip; `current` is the next action. */
function missionRow(o: { title: string; detail?: string; tone: CheckTone; status: string; state: "done" | "current" | "pending"; tip?: string }): HTMLElement {
  return h(
    "li",
    { class: `fr-mission ${o.state}`, title: o.tip ?? [o.title, o.detail].filter(Boolean).join("\n") },
    h("span", { class: "now-step-marker", "aria-hidden": "true" }, o.state === "done" ? "✓" : o.state === "current" ? "▶" : "○"),
    h("span", { class: "fr-mission-text" }, h("span", { class: "fr-mission-title ellipsis" }, o.title), ...(o.detail ? [h("span", { class: "fr-mission-detail ellipsis" }, o.detail)] : [])),
    checkChip(o.status, o.tone),
  );
}

const onboardBtn = (host: CockpitHost, cls = "primary") =>
  iconBtn("play", `Ask agent: ${ONBOARD}`, () => void host.interactive(ONBOARD, ONBOARD_WHY), { class: cls, "data-act": "onboard", title: `Opens your agent interactively with ${ONBOARD}` });

/**
 * The welcome and readiness screen: the kit's onboarding as a mission list, in the order of
 * /agent-kit-onboard's first message (Repository preparation: N of M essential checks
 * ready / Detected / Fixed / Next: one action). Colony only reads readiness.json and opens
 * the agent with /agent-kit-onboard; it applies nothing itself.
 */
function firstRunCard(fr: FirstRun, host: CockpitHost): HTMLElement {
  const recheck = iconBtn("refresh", "Check again", () => void readiness.load(), { class: "link", "data-act": "readiness-recheck", title: `Read ${READINESS_FILE} again (also read on every Mission Control update)` });
  const steps = (install: "done" | "current", onboard: "current" | "pending") => [
    missionRow({ title: "Install Agent Kit", detail: install === "done" ? "" : KIT_INSTALL, tone: install === "done" ? "ok" : "todo", status: install === "done" ? "ready" : "next", state: install }),
    missionRow({ title: "Prepare the repository", detail: `${ONBOARD}: readiness checks, purpose, profile`, tone: "todo", status: onboard === "current" ? "next" : "after install", state: onboard }),
    missionRow({ title: "Start a first plan", detail: "/start-project", tone: "todo", status: "after onboarding", state: "pending" }),
  ];
  let body: Node[];
  let aside: Node[] = [recheck];
  if (fr.kind === "no-kit") {
    body = [
      h("h2", { class: "now-plan-name" }, "This folder has no Agent Kit yet"),
      h("p", { class: "fr-lead" }, "Colony's missions come from the kit: plans, HANDOFF and the repository readiness checks. Three steps lead from here to a first plan."),
      h("ol", { class: "fr-missions", "aria-label": "First-run missions" }, ...steps("current", "pending")),
      h("div", { class: "fr-next" }, h("strong", {}, "Next: "), "install the kit in a terminal tab; the installer asks its own questions there."),
      h(
        "div",
        { class: "actions now-actions" },
        iconBtn("terminals", "Install in a terminal", () => void host.installKit(), { class: "primary", "data-act": "install-kit", title: `${KIT_INSTALL} in a terminal tab of this folder, after a confirmation` }),
        btn("Copy command", () => host.copy(KIT_INSTALL, "the install command"), { class: "status-bar-btn" }),
      ),
    ];
  } else if (fr.kind === "no-report") {
    body = [
      h("h2", { class: "now-plan-name" }, "Prepare the repository"),
      h("p", { class: "fr-lead" }, fr.error ? `${READINESS_FILE} could not be used: ${fr.error}` : `No readiness report yet. ${ONBOARD} checks the folder (agent-kit doctor), writes ${READINESS_FILE} and walks the essential checks with you; they show here as missions.`),
      h("ol", { class: "fr-missions", "aria-label": "First-run missions" }, ...steps("done", "current")),
      h("div", { class: "fr-next" }, h("strong", {}, "Next: "), `run ${ONBOARD} in your agent.`),
      h("div", { class: "actions now-actions" }, onboardBtn(host)),
    ];
  } else {
    const { r } = fr;
    const ready = r.essentials.length - r.unresolved.length;
    const first = r.unresolved[0];
    aside = [pill(`${ready} of ${r.essentials.length} ready`, "awaiting", "⏯"), recheck];
    const rows = r.essentials.map((c) => {
      const [tone, label] = CHECK_STATUS[c.status];
      return missionRow({ title: c.title, detail: c.status === "ready" ? "" : c.next, tone, status: label, state: c.status === "ready" ? "done" : c === first ? "current" : "pending", tip: `${c.title} · ${c.id} (${c.pillar})${c.next ? `\n${c.next}` : ""}` });
    });
    body = [
      h("h2", { class: "now-plan-name" }, `Repository preparation: ${ready} of ${r.essentials.length} essential checks ready.`),
      stepbar(ready, r.essentials.length, true, false),
      h("div", { class: "fr-facts" }, h("div", {}, h("strong", {}, "Detected: "), r.detected.length ? r.detected.join(" · ") : "nothing reported"), h("div", { title: r.fixed.join("\n") }, h("strong", {}, "Fixed: "), !r.fixed.length ? "none" : r.fixed.length <= 2 ? r.fixed.join(" · ") : `${r.fixed.length} safe local fixes applied`)),
      h("ol", { class: "fr-missions", "aria-label": "Essential readiness checks" }, ...rows),
      h("div", { class: "fr-next clamp-2", title: first.next || first.title }, h("strong", {}, "Next: "), `${first.title}${first.next ? ` — ${first.next}` : ""}`),
      h(
        "div",
        { class: "actions now-actions" },
        onboardBtn(host),
        btn("Open readiness.json", () => host.openRepoFile(READINESS_FILE), { class: "status-bar-btn" }),
        ...(r.optionalOpen ? [btn(`${r.optionalOpen} optional check${r.optionalOpen === 1 ? "" : "s"} in the Inbox`, () => host.showTab("inbox"), { class: "link", title: "Non-essential checks reach the Inbox as attention items" })] : []),
      ),
    ];
  }
  const c = h("section", { class: "hero card first-run" }, cardHeader({ title: "First run", icon: "checklist", aside }), ...body);
  c.dataset.firstRun = fr.kind;
  c.dataset.keepScroll = "first-run";
  return c;
}

/** With an active plan the hero stays: the open essentials shrink to one line above it. */
function firstRunStrip(fr: FirstRun, host: CockpitHost): HTMLElement {
  const r = fr.kind === "unresolved" ? fr.r : null;
  const first = r?.unresolved[0];
  const text = r && first ? `Repository preparation: ${r.essentials.length - r.unresolved.length} of ${r.essentials.length} essential checks ready. Next: ${first.title}${first.next ? ` — ${first.next}` : ""}` : `No readiness report yet: ${ONBOARD} prepares the repository.`;
  const s = h("section", { class: "first-run-strip", title: text }, pill("First run", "awaiting", "⏯"), h("span", { class: "grow ellipsis" }, text), onboardBtn(host, "status-bar-btn"));
  s.dataset.firstRun = fr.kind;
  return s;
}

// ---- Mission -------------------------------------------------------------------------
/**
 * Mission home, one fold like the dashboard overview (dashboard.html, min-width 1024px):
 * open gates pinned on top, then a 2x2 grid in pilot order: Current mission (the active
 * run, the current and next to-do), Needs you over Agent runs, Flight Log Now, Queue. At
 * >= 1024px the page does not scroll; each panel scrolls inside. Chats, Activity and the
 * health checks live in the Activity view; the engine form is the run dialog.
 */
export class MissionView extends View {
  constructor(host: CockpitHost, private controls: RunControls) {
    super(host, "cv-mission");
    launches.on(() => this.invalidate());
    // The engine shows in the hero meta row; the run dialog changes it.
    controls.backend.addEventListener("change", () => this.invalidate());
    readiness.on(() => this.invalidate());
    // /agent-kit-onboard rewrites readiness.json; the server's next snapshot is the cue.
    snapshot.on((why) => why === "data" && void readiness.load(3000));
  }

  protected render(): Node[] {
    // Open gates are pinned above everything else: they block a run until answered.
    const out: Node[] = [...this.gateStrip()];
    // First run (no kit, no readiness report, or open essential checks): the readiness
    // missions take the hero's place; without the kit they are the whole view. An active
    // plan keeps its hero and the missions shrink to a strip above the fold.
    const fr = firstRunState();
    if (fr?.kind === "no-kit") {
      out.push(h("div", { class: "first-run-screen" }, firstRunCard(fr, this.host)));
      return out;
    }
    const keepHero = !!fr && !!(snapshot.activePlanFile || launches.pending(this.host.workspaceRoot()));
    if (fr && keepHero) out.push(firstRunStrip(fr, this.host));
    const lead = fr && !keepHero ? firstRunCard(fr, this.host) : this.hero();
    if (!snapshot.data) {
      out.push(h("div", { class: "mission-fold mission-fold-wait" }, lead, ...(this.noData() ?? [])));
      return out;
    }
    // First run without a plan: the missions take the whole left column; a fresh folder
    // has no queue, so the Queue card waits until there is a plan.
    if (fr && !keepHero) out.push(h("div", { class: "mission-fold mission-fold-first-run" }, lead, h("div", { class: "mission-stack" }, this.needsYou(), this.runsCard()), this.flightCard()));
    else out.push(h("div", { class: "mission-fold" }, lead, h("div", { class: "mission-stack" }, this.needsYou(), this.runsCard()), this.flightCard(), this.queueCard()));
    return out;
  }

  private hero(): HTMLElement {
    const now = snapshot.now;
    const plan = snapshot.activePlanFile;
    const sys = snapshot.system;
    // A run Colony launched on another plan than HANDOFF's: show it as the active run
    // until HANDOFF (and so the snapshot) switches to it.
    const pend = snapshot.data ? launches.pending(this.host.workspaceRoot()) : null;
    const liveQ = liveQueueRun(this.host.workspaceRoot());
    const pp = pend ? snapshot.plans().find((p) => p.file === pend.plan) : undefined;
    const pr = pend ? (pp?.progress ?? {}) : obj(now.progress);
    const total = Number(pr.total) || 0;
    const done = Number(pr.completed) || 0;
    const planDone = total > 0 && done >= total;
    // The card's action row (shell ADR amend 2026-10-29 point 1): Play/Stop, Open, Edit,
    // Cancel, Plans, and Kill while a driver run is live. Run plan stays in the top bar too
    // (the global action); Run queue, Open interactive and the Plans dropdown stay there only.
    const heroPlan = pend ? pend.plan : plan;
    const actions = h("div", { class: "actions now-actions" }, ...this.cardRow(heroPlan, pend, pend ? pp?.path || `.cursor/plans/${pend.plan}` : str(now.planPath) || `.cursor/plans/${plan}`));
    const title = pend ? pp?.id || planName(pend.plan) : plan ? str(now.planId) || plan : snapshot.data ? "No active plan" : "Mission";
    const todo = (t: J | null | undefined): Todo => (t && obj(t).id ? { id: str(t.id), content: str(t.content) } : null);
    const lc = pend ? (pp?.lifecycle ?? "") : str(now.lifecycle);
    const status = pend ? (pend.state === "gate" ? "awaiting_user" : pend.state === "ended" ? "idle" : "executing") : str(now.status, plan ? "idle" : "");
    const [stLabel, stTone] = statusMeta(status);
    let pending: HTMLElement[] = [];
    if (pend) {
      const note = h(
        "div",
        { class: "launch-pending click", title: "Open its tab" },
        pill("Launched from Colony", "running", stateMark("run", "running", { still: true })),
        stateChip(pend, "mission-pending", true),
        h("span", { class: "grow" }, `${KIND_LABEL[pend.kind]} · ${pend.backend} · started ${clock(pend.startedAt)} (${elapsed(pend.startedAt)}) · waiting for HANDOFF to switch to this plan. HANDOFF still names ${plan ? planName(plan) : "no plan"}; Run plan runs that one.`),
      );
      note.dataset.plan = pend.plan;
      note.dataset.launch = pend.tabId;
      note.addEventListener("click", () => (pend.runId !== undefined ? this.host.focusRun(pend.runId) : this.host.showTab(pend.tabId)));
      pending = [note];
    }
    const cur = pend ? (pp?.currentTodo ?? null) : todo(now.currentTodo);
    const prev = pend ? ([...(pp?.todos ?? [])].reverse().find((t) => t.status === "completed") ?? null) : todo(now.previousTodo);
    const next = pend ? (pp?.nextTodo ?? null) : todo(now.nextTodo);
    const mode = pend ? `${KIND_LABEL[pend.kind]} · ${pend.backend}` : str(now.mode);
    const engine = this.controls.engineText();
    const meta = metaRow([
      { icon: "folder", text: str(sys.name), title: `Folder: ${str(sys.name)}` },
      { icon: "git", text: str(snapshot.git.branch), mono: true, title: `Branch: ${str(snapshot.git.branch)}` },
      { icon: "mode", text: mode, title: `Mode: ${mode}` },
      engine ? { icon: "engine", text: engine, mono: true, title: `Engine: ${engine} (Run plan, Run queue and Open interactive in the top bar). Change it in the top bar's Run plan dialog.` } : null,
      pend ? { icon: "elapsed", text: `${clock(pend.startedAt)} · ${elapsed(pend.startedAt)}`, mono: true, title: `Started ${pend.startedAt}` } : null,
      !pend && str(now.modifiedAt) ? { icon: "updated", text: ago(now.modifiedAt), mono: true, title: `Updated ${str(now.modifiedAt)}` } : null,
      !pend ? { icon: "elapsed", text: timing(now), mono: true, title: "Elapsed on this plan" } : null,
    ]);
    const gaps = !pend ? str(now.gaps) : "";
    // Open HANDOFF is a secondary link in the header line, never back among the buttons (amend point 3).
    const handoff = snapshot.data && str(now.sourcePath) ? [btn("Open HANDOFF", () => this.host.openRepoFile(str(now.sourcePath)), { class: "link card-handoff", "data-act": "card-handoff", title: `Open ${str(now.sourcePath)} (the rendered preview)`, "aria-label": "Open HANDOFF" })] : [];
    const hero = h(
      "section",
      { class: "hero card" },
      cardHeader({ title: "Current mission", aside: [...handoff, ...(status ? [crossfade(pill(stLabel, stTone, stateMark("mission", missionState(status), { key: "mission" })), "mission-status", status)] : []), ...(lc && lc !== status ? [lifecycleChip(lc)] : [])] }),
      h("h2", { class: "now-plan-name" }, title),
      h("div", { class: "hero-file mono" }, pend ? pend.plan : plan || "HANDOFF names no plan: agent-kit run-plan will stop with “no active plan”."),
      ...pending,
      ...(liveQ ? [liveQueueNote(liveQ, this.host, "mission")] : []),
      ...(total ? [stepbar(done, total, !!cur && !planDone, true, "to-dos")] : []),
      ...(plan || pend ? [stepper(missionSteps(prev, cur, next, { status, planDone, nextUpPlan: pend ? "" : str(now.nextUpPlan), done, total }))] : []),
      ...(gaps ? [h("div", { class: "gaps clamp-3", title: plainMd(gaps) }, h("span", { class: "ag-warn" }, "Gaps "), ...inlineMd(gaps))] : []),
      meta,
      ...(actions.childElementCount ? [actions] : []),
    );
    hero.dataset.keepScroll = "hero";
    return hero;
  }

  /**
   * The action row of the card for `file` (src/missioncard.ts decides each button). The run it
   * governs: the Colony launch the card shows when it is a driver run, else the folder's live
   * driver run (one per folder). A live terminal tab on a plan has no input channel: Stop is
   * off there and points at the tab.
   */
  private cardRow(file: string, pend: Launch | null, path: string): HTMLButtonElement[] {
    const root = this.host.workspaceRoot();
    const pendRun = pend?.runId !== undefined ? runs.runs.get(pend.runId) : undefined;
    const r = pendRun?.running ? pendRun : liveRun(root);
    const run: CardRun | null = r ? { id: r.id, command: r.command, gate: r.gate?.askId ?? "", protocol: r.protocol, stopRequested: r.stopRequested } : null;
    const term = launches.list().find((l) => l.root === root && l.state !== "ended" && l.runId === undefined && (l.kind === "queue" || !!l.plan));
    const terminal = term ? `${term.label}${term.plan ? ` (${planName(term.plan)})` : ""}` : "";
    const busy = r ? `${r.command === "run-plan-all" ? "Queue run" : "Run"} #${r.id} is going in this folder` : terminal ? `${terminal} is going in a terminal tab` : "";
    const acts = file ? planActions(file, snapshot.plans().find((x) => x.file === file) ?? { parked: false, backlog: false }, true, busy) : [];
    const badFile = file ? planFileError(file) : "";
    const ask = (id: "edit" | "cancel") => {
      // A file name Colony cannot pass has no actions: say why instead of doing nothing.
      if (badFile) return this.host.status(`${id === "edit" ? "Edit" : "Cancel"}: ${badFile}`);
      const a = acts.find((x) => x.id === id);
      if (a && !a.disabled) void this.host.interactive(a.prompt, a.why);
    };
    const click = (b: CardButton) => {
      if (b.id === "toggle") {
        if (b.face === "play") return void this.host.runPlan();
        if (r && b.face === "stop-gate") return void this.host.stopRun(r.id, "gate");
        if (r && b.face === "stop-after-tick") return void this.host.stopRun(r.id, "after-tick");
        if (r && b.face === "kill") return void this.host.stopRun(r.id, "kill");
        return;
      }
      if (b.id === "kill" && r) return void this.host.stopRun(r.id, "kill");
      if (b.id === "open") return this.host.openRepoFile(path);
      if (b.id === "edit" || b.id === "cancel") return ask(b.id);
      if (b.id === "plans") return this.host.showTab("plans");
    };
    return cardButtons({ plan: file, run, terminal, busy }).map((b) => {
      const attrs = { class: `status-bar-btn card-btn${b.id === "kill" ? " card-kill" : ""}`, "data-act": b.act, title: b.title, "aria-label": b.label.replace(/…$/, "") };
      const el = b.icon ? iconBtn(b.icon, b.label, () => click(b), attrs) : btn(b.label, () => click(b), attrs);
      el.dataset.card = b.id;
      if (badFile && (b.id === "edit" || b.id === "cancel")) el.title = `${b.label.replace(/…$/, "")}: ${badFile}`;
      if (b.face) el.dataset.face = b.face;
      el.disabled = b.disabled;
      return el;
    });
  }

  /** Every open gate (driver runs and terminal tabs), full prompt and answer controls. */
  private gateStrip(): HTMLElement[] {
    const gates = pendingGates();
    if (!gates.length) return [];
    const s = h(
      "section",
      { class: "gate-strip", "aria-label": "Gates waiting for Ground Control" },
      h("div", { class: "panel-row" }, pill(`${gates.length} gate${gates.length === 1 ? "" : "s"} waiting for Ground Control`, "awaiting", stateMark("run", "gate", { still: true })), h("span", { class: "grow" }), btn("Open Inbox", () => this.host.showTab("inbox"), { class: "link" })),
      ...gates.map((g) => gateCard(g, this.host, "compact mission-gate")),
    );
    return [s];
  }

  private needsYou(): HTMLElement {
    const gates = pendingGates();
    const att = snapshot.attention;
    const tickets = Array.isArray(snapshot.gateExit.tickets) ? snapshot.gateExit.tickets : [];
    const items: Node[] = [];
    if (gates.length) items.push(h("div", { class: "row" }, chip(`${gates.length}`, "chip-gate"), h("span", { class: "grow" }, `gate${gates.length === 1 ? "" : "s"} pinned at the top of Mission`)));
    for (const a of att.slice(0, 4)) {
      const row = h("div", { class: "row click" }, triageChip(a), h("span", { class: "grow ellipsis", title: str(a.findingsSummary) || str(a.label) }, str(a.label)));
      row.addEventListener("click", () => this.host.showTab("inbox"));
      items.push(row);
    }
    if (tickets.length) {
      const row = h("div", { class: "row click", title: "Triage them in the Inbox (Gate exits)" }, chip(`${tickets.length}`, "chip-gate"), h("span", { class: "grow" }, `gate-exit ticket${tickets.length === 1 ? "" : "s"} pending`));
      row.addEventListener("click", () => this.host.showTab("inbox"));
      items.push(row);
    }
    const n = gates.length + att.length + tickets.length;
    const hidden = att.length - Math.min(att.length, 4);
    const c = card(
      { title: "Needs you", aside: n ? [gates.length ? pill(`${n} waiting`, "awaiting", stateMark("run", "gate", { still: true })) : chip(String(n))] : [] },
      ...(items.length ? items : [emptyCta({ headline: "Nothing waits for you", support: "Gates, attention items and gate-exit tickets land here and in the Inbox.", compact: true })]),
      ...(hidden ? [btn(`+${hidden} more in the Inbox`, () => this.host.showTab("inbox"), { class: "link", "data-act": "needs-more" })] : []),
    );
    c.classList.add("needs-you");
    c.dataset.keepScroll = "needs";
    return c;
  }

  private runsCard(): HTMLElement {
    const { mine, kit, kitSeen } = mergeRuns(launches.list(), kitRuns());
    const rows: Node[] = mine.slice(0, 8).map((l) => launchRow(l, kitSeen.get(l.tabId), this.host));
    if (mine.length > 8) rows.push(h("div", { class: "dim small" }, `${mine.length - 8} older launch(es) in this window`));
    for (const k of kit.slice(0, 4)) {
      const r = h("div", { class: "row kit-run", title: k.plan ? `${planName(k.plan)} · ${k.label}` : k.label }, chip("kit", ""), h("span", { class: "grow ellipsis" }, k.plan ? h("strong", {}, planName(k.plan)) : "", k.plan ? " · " : "", k.label), ...(k.at ? [h("span", { class: "run-meta mono" }, ago(k.at))] : []));
      r.dataset.kit = k.key;
      rows.push(r);
    }
    const live = mine.filter((l) => l.state !== "ended").length;
    // The web Mission Control's name for this panel: Crew Monitor.
    const c = card({ title: "Crew Monitor", aside: live ? [pill(`${live} live`, "running", stateMark("run", "running", { still: true }))] : [] }, ...(rows.length ? rows : [this.noRuns()]));
    c.classList.add("runs-card");
    c.dataset.keepScroll = "runs";
    return c;
  }

  private noRuns(): HTMLElement {
    const plan = snapshot.activePlanFile;
    return emptyCta({
      headline: "No runs in this window",
      support: "Each run opens as its own tab: Run plan, Open interactive and the plan actions start one.",
      compact: true,
      actions: [plan ? { label: "Run plan", onClick: () => void this.host.runPlan(), act: "empty-run-plan" } : { label: "New plan", onClick: () => void this.host.launch("start-project", NEW_PLAN_WHY), act: "empty-new-plan" }, { label: "Open interactive", onClick: () => void this.host.interactive(), act: "empty-interactive" }],
    });
  }

  private queueCard(): HTMLElement {
    const { q, queue, cursor, hold, live } = queueNow(this.host.workspaceRoot());
    const mark = (i: number) => (i !== cursor ? String(i + 1) : hold ? "⏸" : "▶");
    const rows = queue.map((p, i) => h("div", { class: `row q-mini ${i < cursor ? (finished(q, p) ? "past" : "past-open") : i === cursor ? (hold ? "held" : "current") : ""}`, title: q.outcomes?.[p] ? `${p} · ${String(q.outcomes[p])}` : p }, h("span", { class: "q-mark" }, mark(i)), h("span", { class: "grow ellipsis" }, planName(p)), ...(q.outcomes?.[p] ? [chip(String(q.outcomes[p]))] : [])));
    const held = hold ? [h("div", { class: "queue-held" }, pill("Held", "awaiting", stateMark("queue", "held")), h("span", { class: "grow" }, holdText(hold, queue[cursor])))] : [];
    // Run queue lives in the hero; the card only links to the Queue view.
    const acts = h("div", { class: "actions" }, btn("Open Queue", () => this.host.showTab("queue"), { class: "link" }));
    const pos = queue.length && cursor >= 0 ? [h("span", { class: "card-count mono", title: "Queue cursor: the plan the queue runs now" }, `plan ${Math.min(cursor + 1, queue.length)} of ${queue.length}`)] : [];
    const liveRow = live ? [h("div", { class: "row dim small queue-live-row" }, chip("live", "chip-done"), h("span", { class: "grow ellipsis" }, `queue run #${live.id} · ${live.backend}${live.queue?.status ? ` · ${live.queue.status}` : ""}`))] : [];
    const c = card({ title: "Queue", aside: pos }, ...held, ...liveRow, ...(rows.length ? rows : [noQueue(true)]), acts);
    c.classList.add("queue-card");
    c.dataset.keepScroll = "queue";
    return c;
  }

  private flightCard(): HTMLElement {
    const f = snapshot.flightLog;
    const cur = str(f.current);
    const warnings = Array.isArray(f.warnings) ? f.warnings.length : 0;
    const more = btn(warnings ? `Open Flight Log (${warnings} warning${warnings === 1 ? "" : "s"})` : "Open Flight Log", () => this.host.showTab("flight"), { class: "link" });
    const c = card(
      "Flight Log",
      cur ? h("div", { class: `flight-log-card flight-log-card-current flight-log-kind-${flKind(str(f.currentKind))}`, title: plainMd(cur) }, h("span", { class: "flight-log-card-label" }, `Now · ${str(f.currentKind, "residual")}`), h("div", { class: "flight-log-card-text" }, ...inlineMd(cur))) : empty("All clear: no open residuals."),
      more,
    );
    c.classList.add("flight-card");
    c.dataset.keepScroll = "flight";
    return c;
  }
}

// ---- Chats ---------------------------------------------------------------------------
/** The Chats rail item: the agent runs going now in this folder (driver runs, interactive and
 *  queue terminal tabs; a click focuses the tab), then the folder's saved agent chats, every
 *  chat of the read, resumable (kit ADR 2026-10-24 amend 2026-11-19, point 3). The agent
 *  definitions stay in Workspace → Agents. */
export class ChatsView extends View {
  /** The list shows the newest few until the operator asks for all of them. */
  private allChats = false;
  /** Beside the body, not in it: a render of the lists never rebuilds the message field. */
  readonly groups = new ChatGroups();

  constructor(host: CockpitHost) {
    super(host, "cv-chats");
    this.el.append(this.groups.el);
    chats.on(() => {
      // A new folder (or a failed read) starts folded again.
      if (!chats.list) this.allChats = false;
      this.invalidate();
    });
    launches.on(() => this.invalidate());
  }

  show() {
    const opened = !this.visible || !this.groups.loaded;
    super.show();
    if (opened) void this.groups.open();
  }

  protected keepsFocus(el: HTMLElement): boolean {
    return this.groups.el.contains(el);
  }

  /** Saved chats and live runs do not need the kit's data. */
  protected render(): Node[] {
    // The one card straight in the view body (a flex column), so it takes the view's whole
    // inline size; an auto-fill .grid here held it to one 380px+ track (kit plan
    // colony-ux-panes-bento-rail u9, U0-04). Its rows reflow from the card's own width.
    return [this.chatsCard()];
  }

  /** The launches of this window still going in the open folder, newest first. */
  private liveRows(): HTMLElement[] {
    const root = this.host.workspaceRoot();
    const live = launches.list().filter((l) => l.state !== "ended" && l.root === root);
    return live.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map((l) => launchRow(l, undefined, this.host));
  }

  private chatsCard(): HTMLElement {
    const l = chats.list;
    const all = l?.sessions ?? [];
    const live = this.liveRows();
    const rows: Node[] = (this.allChats ? all : all.slice(0, CHATS_SHOWN)).map((c) => chatRow(c, this.host));
    if (!this.allChats && all.length > CHATS_SHOWN)
      rows.push(
        btn(`All ${all.length} chats`, () => {
          this.allChats = true;
          this.invalidate();
        }, { class: "link" }),
      );
    const older = l ? l.total - all.length : 0;
    if (older > 0) rows.push(h("div", { class: "dim small" }, `${older} older chat${older === 1 ? "" : "s"} not listed (only the newest ${all.length} are read)`));
    const refresh = iconBtn("refresh", chats.loading ? "Reading…" : "Refresh", () => void chats.refresh(), { class: "link", "data-act": "chats-refresh", title: "Read the saved sessions of this folder again" });
    const none = empty(
      l || !chats.loading
        ? "No saved chats for this folder. Claude Code saves each session per start folder (~/.claude/projects/<folder>/); this list shows the ones started in this workspace folder. Open interactive with the claude engine starts one."
        : "Reading the saved chats…",
    );
    const body = chats.error ? [empty(`Saved chats unavailable: ${chats.error}`)] : rows.length ? rows : [none];
    // One list: what runs now first, under its own label, then what can be resumed.
    const head = live.length ? [h("div", { class: "chats-sub dim small", "data-sub": "live" }, "Running now"), ...live, h("div", { class: "chats-sub dim small", "data-sub": "saved" }, "Saved")] : [];
    const aside = [
      ...(live.length ? [pill(`${live.length} live`, "running", stateMark("run", "running", { still: true }))] : []),
      ...(l?.total && !chats.error ? [h("span", { class: "card-count mono", title: l.dir ?? "" }, `${l.total} saved`)] : []),
      refresh,
    ];
    const c = card({ title: "Chats", aside }, ...head, ...body);
    c.classList.add("chats-card");
    return c;
  }
}

// ---- Activity ------------------------------------------------------------------------
/** The kit's recent activity and the full health checks: out of the Cockpit fold. Health is a
 *  part of this view, not a Workspace section (kit ADR 2026-10-24 amend 2026-11-19, point 2):
 *  `view:health` opens it at the health card (showPart). */
export class ActivityView extends View {
  private part = "";

  constructor(host: CockpitHost) {
    super(host, "cv-activity");
  }

  protected render(): Node[] {
    return this.noData() ?? [h("div", { class: "grid" }, this.activityCard(), this.healthCard())];
  }

  show() {
    super.show();
    const part = this.part;
    this.part = "";
    if (part) this.el.querySelector<HTMLElement>(`[data-part="${part}"]`)?.scrollIntoView({ block: "start" });
  }

  /** Scroll `part` (`health`) into sight on the next show. */
  showPart(part: string) {
    this.part = part;
    if (this.visible) this.show();
  }

  private activityCard(): HTMLElement {
    const list = snapshot.activity.slice(0, 20);
    // One column template for the list (rows are subgrids): the kind chips share a column, so
    // every label starts at the same x, and the time column stays put on rows without a time.
    const rows = list.map((a) => h("div", { class: "row act-row" }, chip(str(a.kind)), h("span", { class: "ellipsis", title: str(a.label) }, str(a.label)), h("span", { class: "run-meta mono" }, ago(a.at))));
    return card("Activity", ...(rows.length ? [h("div", { class: "act-list" }, ...rows)] : [empty("No recent activity.")]));
  }

  /** Every check: its state, id and detail, with the overall status and the pass count. */
  private healthCard(): HTMLElement {
    const hl = snapshot.health;
    const checks: J[] = Array.isArray(hl.checks) ? hl.checks : [];
    const failing = checks.filter((c) => !c.ok).length;
    const status = str(hl.status, failing ? "degraded" : "ok");
    // Chip, id and detail each in their own column of the list's template (rows are subgrids),
    // each text ellipsized in its own box: the id never paints under the detail; a narrow card
    // stacks the detail under the id (styles.css .health-card).
    const rows = checks.map((c) => {
      const detail = str(c.detail);
      const el = h(
        "div",
        { class: "kv-row health-row" },
        checkChip(str(c.label, str(c.id)), c.ok ? "ok" : "fail"),
        h("span", { class: "health-id dim small mono ellipsis", title: str(c.id) }, str(c.id)),
        h("span", { class: "health-detail dim small ellipsis", title: detail }, detail),
      );
      el.dataset.key = str(c.id);
      return el;
    });
    const c = card(
      { title: "Health", icon: "health", aside: checks.length ? [chip(status, status === "ok" ? "chip-done" : "chip-failed"), h("span", { class: "card-count" }, `${checks.length - failing} of ${checks.length} pass`)] : [] },
      ...(rows.length ? [h("div", { class: "health-list" }, ...rows)] : [empty("No health checks in the snapshot.")]),
    );
    c.classList.add("health-card");
    c.dataset.part = "health";
    return c;
  }
}

// ---- Plans ---------------------------------------------------------------------------
const PLAN_FILTERS: [string, string, (p: McPlan) => boolean][] = [
  ["open", "Open", (p) => p.lifecycle !== "completed"],
  ["backlog", "Backlog", (p) => p.lifecycle === "backlog"],
  ["parked", "Parked", (p) => p.lifecycle === "parked"],
  ["incomplete", "Incomplete", (p) => p.lifecycle === "incomplete"],
  ["completed", "Completed", (p) => p.lifecycle === "completed"],
  ["all", "All", () => true],
];
/** Frontmatter strings can reach the snapshot with their YAML escapes (\\"): show plain quotes. */
const unescapeQuotes = (t: string) => t.replace(/\\"/g, '"');
const TODO_ICON: Record<string, string> = { completed: "✓", in_progress: "▶", pending: "○", cancelled: "✕" };

/** run-plan-all queue role (dashboard .queue-role-pill: colored text, no fill). */
const ROLE: Record<string, [string, string]> = { next_up: ["Next up", "next-up"], queued: ["Queued", "queued"], executing: ["Executing", "executing"], done: ["Done", "done"] };
function rolePill(role: string): HTMLElement {
  const [label, cls] = ROLE[role] ?? [role.replace(/_/g, " "), "queued"];
  return h("span", { class: `role-pill role-${cls}` }, label);
}

export class PlansView extends View {
  private filter = "open";
  private query = "";
  private expanded = new Set<string>();
  private search = h("input", { type: "search", placeholder: "Filter plans", class: "search" });

  constructor(host: CockpitHost) {
    super(host, "cv-plans");
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.invalidate();
      this.flush(true);
      this.search.focus();
    });
  }

  protected render(): Node[] {
    const nd = this.noData();
    if (nd) return nd;
    const plans = snapshot.plans();
    const active = snapshot.activePlanFile;
    const chips = PLAN_FILTERS.map(([id, label, f]) => {
      const n = plans.filter(f).length;
      const b = btn(`${label} ${n}`, () => {
        this.filter = id;
        this.invalidate();
      }, { class: `filter ${this.filter === id ? "on" : ""}` });
      b.dataset.filter = id;
      return b;
    });
    const f = PLAN_FILTERS.find((x) => x[0] === this.filter)?.[2] ?? (() => true);
    const order = (p: McPlan) => (p.file === active ? 0 : p.queueRole === "executing" ? 1 : p.queueIndex !== null ? 2 + p.queueIndex : 50);
    const shown = plans
      .filter(f)
      .filter((p) => !this.query || `${p.id} ${p.file} ${p.overview}`.toLowerCase().includes(this.query))
      .sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
    return [
      h("div", { class: "toolbar" }, h("div", { class: "chips" }, ...chips), h("div", { class: "actions" }, this.search, newPlanBtn(this.host), backlogAddBtn(this.host))),
      h("div", { class: "plan-list" }, ...(shown.length ? shown.map((p) => this.row(p, p.file === active)) : [this.noPlans(plans.length)])),
    ];
  }

  private noPlans(total: number): HTMLElement {
    if (!total)
      return emptyCta({
        icon: "plans",
        headline: "No plans yet",
        support: "A plan is a list of to-dos the agent runs one tick at a time. /start-project makes one active; /backlog-add parks one in the backlog.",
        actions: [
          { label: "New plan", onClick: () => void this.host.launch("start-project", NEW_PLAN_WHY), act: "empty-new-plan" },
          { label: "Add to backlog", onClick: () => void this.host.launch("backlog-add", BACKLOG_ADD_WHY), act: "empty-backlog-add" },
        ],
      });
    return emptyCta({
      icon: "plans",
      headline: "No plans match",
      support: `${total} plan${total === 1 ? "" : "s"} in the snapshot; none fits this filter${this.query ? " and search" : ""}.`,
      compact: true,
      actions: [
        {
          label: "Show all plans",
          onClick: () => {
            this.filter = "all";
            this.query = "";
            this.search.value = "";
            this.invalidate();
          },
          act: "plans-show-all",
        },
      ],
    });
  }

  private row(p: McPlan, active: boolean): HTMLElement {
    const open = this.expanded.has(p.file);
    // Run and Resume send the file as one token: a name Colony cannot pass gets a status line
    // at the click (and on the tooltip), never a refusal after it.
    const badFile = planFileError(p.file);
    const withPlan = (label: string, prompt: string, why?: string) => (badFile ? this.host.status(`${label}: ${badFile}`) : void this.host.interactive(prompt, why));
    const acts: HTMLElement[] = [btn("Open", () => this.host.openRepoFile(p.path || `.cursor/plans/${p.file}`), { class: "status-bar-btn", title: p.path })];
    // The HANDOFF plan runs from Mission (Run plan); other open plans get activated here.
    if (!active && p.lifecycle !== "completed") {
      acts.unshift(
        btn("Run…", () => withPlan("Run", `/run-plan ${p.file}`, `agent-kit run-plan only runs the HANDOFF plan (${snapshot.activePlanFile || "none"}). This opens your agent interactively with /run-plan ${p.file}, which activates it.`), {
          class: "status-bar-btn",
          "data-act": "run-other",
          title: badFile ? `Run: ${badFile}` : "Opens your agent interactively with /run-plan <plan> (agent-kit run-plan has no plan argument)",
        }),
      );
    }
    if (["parked", "incomplete", "executing", "awaiting_user"].includes(p.lifecycle)) acts.push(btn("Resume…", () => withPlan("Resume", `/continue-plan ${p.file}`), { class: "status-bar-btn", title: badFile ? `Resume: ${badFile}` : "/continue-plan in your agent, interactively" }));
    // Edit, then the remove commands its HANDOFF list allows (Archive: parked; Cancel, Delete:
    // backlog); the HANDOFF plan offers Edit and Cancel (/cancel-plan, off during a run; src/plancrud.ts).
    acts.push(planCrudButton(p.file, p, active, (prompt, why) => this.host.interactive(prompt, why), "Archive and delete stop on the active plan; Cancel is /cancel-plan.", active ? runBusy(this.host.workspaceRoot()) : "", (why) => this.host.status(`Plan: ${why}`)));
    const inProgress = p.todos.filter((t) => t.status === "in_progress").length;
    const pct = p.progress.total ? Math.round((100 * p.progress.completed) / p.progress.total) : 0;
    const head = h(
      "div",
      { class: `plan-row ${active ? "active" : ""}` },
      h("span", { class: "caret" }, open ? "▾" : "▸"),
      h(
        "div",
        { class: "plan-main grow" },
        h(
          "div",
          { class: "plan-title-line" },
          h("strong", { class: "plan-title ellipsis", title: `${p.id}\n${p.file}` }, p.id),
          lifecycleChip(p.lifecycle),
          ...(active ? [h("span", { class: "role-pill role-active" }, "● HANDOFF")] : []),
          ...(p.queueRole !== "none" && !(p.queueRole === "executing" && p.lifecycle === "executing") ? [rolePill(p.queueRole)] : []),
          h("span", { class: "plan-count" }, p.progress.label || `${p.progress.completed} of ${p.progress.total} complete`),
        ),
        ...(p.progress.total ? [stepbar(p.progress.completed, p.progress.total, inProgress > 0, false)] : []),
        ...(p.overview ? [h("div", { class: "plan-overview clamp-2", title: unescapeQuotes(p.overview) }, unescapeQuotes(p.overview))] : []),
        metaRow([
          { icon: "plans", text: p.file, mono: true, title: p.path },
          { icon: "checklist", text: `${pct}%`, mono: true },
          inProgress ? { icon: "elapsed", text: `${inProgress} in progress` } : null,
          p.currentTodo || p.nextTodo ? { icon: "mode", text: `Next: ${(p.currentTodo ?? p.nextTodo)!.id}`, mono: true, title: (p.currentTodo ?? p.nextTodo)!.content } : null,
        ]),
      ),
      h("div", { class: "actions" }, ...acts),
    );
    head.dataset.plan = p.file;
    head.addEventListener("click", () => {
      if (open) this.expanded.delete(p.file);
      else this.expanded.add(p.file);
      this.invalidate();
    });
    if (!open) return head;
    const todos = p.todos.length
      ? p.todos.map((t) => h("div", { class: `todo st-${t.status}` }, h("span", { class: "todo-icon" }, TODO_ICON[t.status] ?? "·"), h("span", { class: "now-todo-id" }, t.id), h("span", { class: "clamp-2", title: unescapeQuotes(t.content) }, unescapeQuotes(t.content))))
      : [empty("No to-do list in the snapshot.")];
    return h("div", { class: "plan-wrap open" }, head, h("div", { class: "todos" }, ...todos));
  }
}

// ---- Queue ---------------------------------------------------------------------------
export class QueueView extends View {
  /** `chat`: the driver chat panel under the queue's hero card (./driverchat.ts). */
  constructor(host: CockpitHost, private chat?: DriverChat) {
    super(host, "cv-queue");
    // A live queue run's queue_state moves the cursor before the next snapshot does.
    runs.on((c) => c.kind === "state" && c.run.command === "run-plan-all" && this.invalidate());
  }

  protected render(): Node[] {
    const nd = this.noData();
    if (nd) return nd;
    const { q, queue, cursor, hold, live } = queueNow(this.host.workspaceRoot());
    const plans = new Map(snapshot.plans().map((p) => [p.file, p]));
    // Done = finished plans only (a passed, deferred plan is not done); the label says plans.
    const done = queue.filter((f) => finished(q, f)).length;
    const runnable = queueRunnable(q, queue, cursor, !!hold);
    const running = live ? live.queue?.status?.toLowerCase() !== "stopped" : /\brunning\b/i.test(str(q.status));
    const [stLabel, stTone, stState]: [string, Tone, string] = hold ? ["Held", "awaiting", "held"] : running ? ["Running", "executing", "running"] : queue.length ? ["Idle", "idle", "idle"] : ["No queue", "idle", "idle"];
    const head = h(
      "section",
      { class: "hero card" },
      cardHeader({ title: "Run queue", icon: "queue", aside: [crossfade(pill(stLabel, stTone, stateMark("queue", stState, { key: "queue-hero" })), "queue-hero", stLabel)] }),
      h("h2", { class: "now-plan-name" }, queue.length ? `${queue.length} plans · cursor ${cursor >= 0 ? cursor + 1 : "-"}${hold ? " · held" : ""}` : "No queue"),
      ...(queue.length ? [stepbar(done, queue.length, cursor >= 0 && cursor < queue.length && !hold, true, "plans done")] : []),
      metaRow([
        { icon: "mode", text: "run-plan-all", mono: true },
        q.nextUpPlan ? { icon: "plans", text: `Next up: ${planName(String(q.nextUpPlan))}`, mono: true } : null,
        // No cut at a fixed length: the meta value ellipsizes by width, the title has it all.
        str(q.status) ? { icon: "updated", text: str(q.status).split("\n")[0], title: str(q.status) } : null,
      ]),
      ...(hold ? [h("div", { class: "queue-held" }, pill("Held", "awaiting", stateMark("queue", "held")), h("span", { class: "grow" }, holdText(hold, queue[cursor] ?? ""), " The queue resumes at its cursor once that run hands HANDOFF back (Queue status in HANDOFF)."))] : []),
      ...(live ? [liveQueueNote(live, this.host, "queue")] : []),
      h(
        "div",
        { class: "actions now-actions" },
        // No queue: Run queue is how one is made (primary). A held or spent queue: secondary.
        runQueueBtn(this.host, runnable || !queue.length ? "primary" : "status-bar-btn", runnable || !queue.length ? RUN_QUEUE_TIP : `${RUN_QUEUE_TIP}. Nothing left to run from the cursor: every plan has an outcome or the queue is held.`),
        btn("Open HANDOFF", () => this.host.openRepoFile(".cursor/HANDOFF.md"), { class: "status-bar-btn" }),
      ),
      h("p", { class: "hint" }, "Run queue starts agent-kit run-plan-all, with or without a queue in HANDOFF: without one it proposes a queue from the active plan and the backlog and asks you to confirm it (queue-confirm); with no eligible plan it reports that and stops. On an engine with driver protocol 1.2.0 or newer it runs as an agent tab: its gates appear in the Inbox and this view follows its queue_state events. An older engine opens it in a terminal tab, where its numbered gates are answered."),
    );
    const rows = queue.map((file, i) => {
      const p = plans.get(file);
      const state = i < cursor ? (finished(q, file) ? "past" : "past-open") : i === cursor ? (hold ? "held" : "current") : "future";
      const outcome = q.outcomes?.[file] ? String(q.outcomes[file]) : "";
      const marker = state === "past" ? "\u2713" : state === "current" ? "\u25B6" : state === "held" ? "\u23F8" : String(i + 1);
      const r = h(
        "div",
        { class: `q-row ${state}` },
        h("span", { class: "q-idx now-step-marker", "aria-hidden": "true" }, marker),
        h(
          "div",
          { class: "grow q-main" },
          h("div", { class: "plan-title-line" }, h("strong", { class: "ellipsis", title: `${p?.id || planName(file)}\n${file}` }, p?.id || planName(file)), ...(p ? [lifecycleChip(p.lifecycle)] : []), ...(outcome && outcome !== p?.lifecycle ? [chip(outcome, outcome === "completed" ? "chip-done" : "chip-parked")] : []), ...(p ? [h("span", { class: "plan-count" }, p.progress.label || `${p.progress.completed} of ${p.progress.total} complete`)] : [])),
          ...(p && p.progress.total ? [stepbar(p.progress.completed, p.progress.total, p.todos.some((t) => t.status === "in_progress"), false)] : []),
          p ? metaRow([{ icon: "plans", text: file, mono: true }, p.currentTodo ? { icon: "mode", text: `Next: ${p.currentTodo.id}`, mono: true, title: p.currentTodo.content } : null]) : h("div", { class: "dim small" }, "plan file not in the snapshot"),
        ),
        btn("Open", () => this.host.openRepoFile(p?.path || `.cursor/plans/${file}`), { class: "status-bar-btn" }),
      );
      r.dataset.plan = file;
      return r;
    });
    const status = str(q.status);
    return [head, ...(this.chat ? [this.chat.attach()] : []), h("div", { class: "q-list" }, ...(rows.length ? rows : [noQueue(false)])), ...(status ? [card("Queue status (HANDOFF)", prose(status))] : [])];
  }

  protected keepsFocus(el: HTMLElement): boolean {
    return !!this.chat?.owns(el);
  }
}

// ---- Flight Log ----------------------------------------------------------------------
export class FlightLogView extends View {
  constructor(host: CockpitHost) {
    super(host, "cv-flight");
  }

  protected render(): Node[] {
    const nd = this.noData();
    if (nd) return nd;
    const f = snapshot.flightLog;
    const out: Node[] = [];
    const entry = (label: string, text: string, kind: string, source: string, command: string | null, at?: string) =>
      h(
        "div",
        { class: `fl-card flight-log-card flight-log-kind-${flKind(kind)} ${label === "Now" ? "now flight-log-card-current" : label === "Earlier" ? "flight-log-card-past" : "flight-log-card-warning"}` },
        h("span", { class: "flight-log-card-label" }, [label, kind.toLowerCase() === label.toLowerCase() ? "" : kind].filter(Boolean).join(" · ")),
        h("div", { class: "flight-log-card-text fl-text" }, text),
        metaRow([at ? { icon: "updated", text: `${ago(at)}`, mono: true, title: at } : null, source ? { icon: "plans", text: source, mono: true } : null], "flight-log-card-meta"),
        h(
          "div",
          { class: "flight-log-card-actions" },
          btn("Open", () => this.host.openRepoFile(source || ".cursor/HANDOFF.md"), { class: "status-bar-btn" }),
          ...(command
            ? [
                btn("Plan the fix", () => void launchGoal(this.host, "backlog-add", command, "Flight Log: /backlog-add turns this residual into a backlog plan with to-dos; it asks before it writes."), { class: "status-bar-btn", "data-act": "fix-with-agent", title: "Open your agent already running /backlog-add with this fix prompt" }),
                btn("Copy fix prompt", () => this.host.copy(command, "fix prompt"), { class: "status-bar-btn link", title: "Copied for your agent's chat input" }),
              ]
            : []),
        ),
      );
    if (str(f.current)) out.push(entry("Now", str(f.current), str(f.currentKind), str(f.sourcePath), str(obj(f.currentAction).command) || null));
    for (const w of Array.isArray(f.warnings) ? f.warnings : []) out.push(entry(str(w.title, "Warning"), str(w.text), str(w.kind, "warning"), str(w.sourcePath), str(obj(w.action).command) || null));
    // Gate-exit tickets are triaged in the Inbox (Gate exits); here only a pointer to it.
    const tickets = Array.isArray(f.tickets) && f.tickets.length ? f.tickets : Array.isArray(snapshot.gateExit.tickets) ? snapshot.gateExit.tickets : [];
    if (tickets.length) out.push(h("div", { class: "row" }, chip(String(tickets.length), "chip-gate"), h("span", { class: "grow" }, `gate-exit ticket${tickets.length === 1 ? "" : "s"} pending`), btn("Open in the Inbox", () => this.host.showTab("inbox"), { class: "link" })));
    const triages = Array.isArray(f.quietOpenTriages) ? f.quietOpenTriages : [];
    if (triages.length) out.push(card("Open triages", ...triages.map((t: J) => h("div", { class: "row" }, triageChip(t), h("span", { class: "grow ellipsis", title: str(t.findingsSummary) }, str(t.label)), btn("Inbox", () => this.host.showTab("inbox"), { class: "link" })))));
    const past = Array.isArray(f.past) ? f.past : [];
    for (const p of past) out.push(entry("Earlier", str(p.text), str(p.kind), str(p.sourcePath), null, str(p.at)));
    // Ticks of the runs in this window (live), then the at-rest tick logs (runLogs).
    const live = runs
      .list()
      .flatMap((r) => r.reviews.map((rv) => ({ r, rv })))
      .sort((a, b) => b.rv.at.localeCompare(a.rv.at));
    if (live.length) {
      out.push(
        card(
          "Ticks in this window",
          ...live.map(({ r, rv }) => {
            const row = h("div", { class: "row click" }, chip(`tick ${rv.tick}`), h("span", { class: "grow ellipsis mono small" }, rv.resultLine || "no LOOP_TICK_RESULT"), h("span", { class: "run-meta mono" }, `${runLabel(r)} · ${rv.files.length} files`));
            row.addEventListener("click", () => this.host.focusRun(r.id));
            return row;
          }),
        ),
      );
    }
    const logs = snapshot.runLogs;
    out.push(
      card(
        "Tick logs (.cursor/loop-logs)",
        ...(logs.length
          ? logs.map((l) => {
              const res = obj(l.result);
              const row = h(
                "div",
                { class: "log-row" },
                h("div", { class: "row" }, chip(str(l.kind)), h("strong", { class: "ellipsis grow mono small" }, str(l.id)), str(l.sentinel) ? chip(str(l.sentinel).replace(/^LOOP_TICK_RESULT:\s*/, ""), "chip-done") : "", ...(Array.isArray(l.gates) && l.gates.length ? [chip(`gates ${l.gates.join(", ")}`, "chip-gate")] : []), h("span", { class: "run-meta mono" }, ago(l.updatedAt)), btn("Open", () => this.host.openRepoFile(str(l.path)), { class: "link" })),
                str(l.lastText) ? h("div", { class: "dim small clamp-3", title: str(l.lastText) }, str(l.lastText)) : "",
                res.isError ? h("div", { class: "ag-err small" }, `result: ${str(res.subtype, "error")}`) : "",
              );
              return row;
            })
          : [empty("No headless tick logs yet.")]),
      ),
    );
    return out.length ? out : [empty("Flight Log is empty.")];
  }
}
