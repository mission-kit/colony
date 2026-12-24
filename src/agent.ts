// Engine picker and run start for `agent-kit run-plan --events ndjson` (driver mode).
// The controls live in the run dialog (Run plan in Mission); each run then opens its own center
// tab (./transcript.ts). Runs live in ./runs.ts. Colony never answers a gate by itself.
import { open } from "@tauri-apps/plugin-dialog";
import { api, type BackendChoice, errText, h } from "./api";
import { type Gate, type Run, runs } from "./runs";
import { noteProblem, preanswerSetting } from "./resolver";
import { parseBudget } from "./usage";

/**
 * Shown text for each engine id. The id itself is what `--backend` takes and
 * what settings remember, so it never changes; this is presentation only.
 * `openrouter` is the backend that runs through Ori, so the picker names the
 * vendor the operator recognizes instead of the id.
 */
const ENGINE_LABELS: Record<string, string> = {
  openrouter: "OpenRouter",
};

/** The engines before the backend table arrives (the `local` rows need the engine's answer). */
const FALLBACK_IDS = ["claude", "codex", "cursor-acp", "cursor-agent", "openrouter", "auto"];

/**
 * A local model's picker value: `local:<kit id>` (the kit id has colons of its own, so only
 * the first `local:` is the prefix). The engine is `local` and the id is its `--model`.
 */
export const LOCAL_PREFIX = "local:";

/** What a run starts with: the `--backend` and, when set, the `--model`. */
export interface EngineSelection { backend: string; model?: string }

/** One `<option>` of the engine picker. */
export interface EngineOption { value: string; text: string; disabled: boolean; title: string }

const SOURCE_NAMES: Record<string, string> = { omarchy: "Omarchy", ollama: "Ollama", lmstudio: "LM Studio", llamacpp: "llama.cpp" };

/** The picker value of a backend row: the id, or `local:<model>` for a local model row. */
export function choiceValue(c: BackendChoice): string {
  return c.id === "local" && c.model ? `${LOCAL_PREFIX}${c.model}` : c.id;
}

/** A picker value -> the backend and, for a local model, its kit id. */
export function splitEngine(value: string): { backend: string; localModel?: string } {
  if (value.startsWith(LOCAL_PREFIX)) return { backend: "local", localModel: value.slice(LOCAL_PREFIX.length) };
  return { backend: value };
}

/**
 * Shown text of a local model row: `Local · <label> (<source>, <state>)`. Running; stopped
 * starts on run (the run starts it); not-fit and any other reason it cannot run name it.
 */
export function localOptionText(c: BackendChoice): string {
  if (!c.model) return c.needsEngine ? "Local models (needs a newer engine)" : "Local models (unavailable)";
  const src = SOURCE_NAMES[c.source ?? ""] ?? c.source ?? "";
  const state = c.state === "not-fit"
    ? `doesn't fit${c.reason ? `: ${c.reason}` : ""}`
    : !c.available
      ? (c.reason ?? "can't run")
      : c.state === "stopped"
        ? "stopped, starts on run"
        : c.state || "running";
  return `Local · ${c.label || c.model} (${[src, state].filter(Boolean).join(", ")})`;
}

/**
 * The engine picker's options for the backend table. `keep` is the value to keep selected: a
 * local model that is not listed (removed, or the table not read yet) stays as one disabled
 * option, so a remembered choice never turns into another engine by itself.
 */
export function engineOptions(choices: BackendChoice[], keep = "", loaded = true): EngineOption[] {
  const rows = choices.length ? choices : FALLBACK_IDS.map((id) => ({ id, bin: "", available: true, note: "", needsEngine: null }) as BackendChoice);
  const out: EngineOption[] = rows.map((c) => {
    if (c.id === "local") {
      const why = c.model ? (c.available ? "" : (c.reason ?? "")) : (c.reason ?? "");
      return { value: choiceValue(c), text: localOptionText(c), disabled: !c.available, title: [c.note, why].filter(Boolean).join(" · ") };
    }
    const name = ENGINE_LABELS[c.id] ?? c.id;
    // The option VALUE stays the backend id (it is a `--backend` argument); only the shown
    // text is prettified. Unknown ids keep their raw id.
    const text = choices.length && !c.available ? `${name} (not on PATH)` : c.needsEngine ? `${name} (needs engine ${c.needsEngine})` : name;
    return { value: c.id, text, disabled: false, title: c.note };
  });
  if (keep.startsWith(LOCAL_PREFIX) && !out.some((o) => o.value === keep)) {
    const id = keep.slice(LOCAL_PREFIX.length);
    out.push({ value: keep, text: `Local · ${id} (${loaded ? "not found now" : "checking…"})`, disabled: true, title: loaded ? `${id} is not in agent-kit models now (removed, or its server is down)` : "Reading the local models…" });
  }
  return out;
}

/** The On limit targets: every engine but auto and local (a local run never moves, and no
 *  run moves onto a local model). */
export function limitIds(choices: BackendChoice[]): string[] {
  const ids = choices.length ? choices.map((c) => c.id) : FALLBACK_IDS;
  return [...new Set(ids)].filter((id) => id !== "auto" && id !== "local");
}

/** The key handling the run dialog shares: the fields of a KeyboardEvent it reads. */
export interface DialogKey { key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean }

/**
 * What a key does in the run dialog, `tag` being the focused element's tag name. Escape
 * cancels. Enter starts from a text field or a picker; in the multi-line Note it adds a line
 * and Ctrl+Enter (Cmd+Enter) starts; on a focused button it stays that button's own click
 * (Start starts, Cancel cancels), so one Enter never starts twice.
 */
export function dialogKey(ev: DialogKey, tag: string): "start" | "cancel" | null {
  if (ev.isComposing) return null;
  if (ev.key === "Escape") return "cancel";
  if (ev.key !== "Enter") return null;
  const t = tag.toUpperCase();
  if (t === "BUTTON" || t === "A") return null;
  if (t === "TEXTAREA") return ev.ctrlKey || ev.metaKey ? "start" : null;
  return "start";
}

/**
 * Why the queue dialog's Note cannot go to `run-plan-all --note`, or null when it can. The
 * relaunch needs one (it is the point of the relaunch); Run queue takes it optionally.
 */
export function queueNoteProblem(note: string, required: boolean): string | null {
  if (!note.trim()) return required ? "The resolution note is empty: write what you did about each gate, or cancel" : null;
  return noteProblem(note);
}

/** What the queue dialog starts with (read when Start is pressed, not when it opens). */
export interface QueueStart { backend: string; model?: string; note?: string }

/** The queue lightbox (Run queue, Relaunch with resolution) over the shared run dialog. */
export interface QueueDialog {
  /** `queue`: Run queue. `relaunch`: Relaunch with resolution (the note is required). */
  kind: "queue" | "relaunch";
  /** What the run does: resume or propose, driver run or terminal tab, never /git-prod. */
  lines: string[];
  /** The Note field: its prefill, or why it is off (`off`: shown disabled with the reason);
   *  null leaves the field out (the reason is then one of `lines`). */
  note: { value: string; off?: string } | null;
  onStart: (o: QueueStart) => unknown;
  onCancel?: () => void;
}

const KEYS_HINT = "Enter starts \u00b7 Esc or a click outside cancels";
const NOTE_KEYS_HINT = "Enter adds a line in the note, Ctrl+Enter starts \u00b7 Esc or a click outside cancels";

export class RunControls {
  readonly backend: HTMLSelectElement;
  readonly ticks: HTMLInputElement;
  readonly onLimit: HTMLSelectElement;
  readonly model: HTMLInputElement;
  readonly note: HTMLElement;
  readonly el: HTMLElement;
  /** The Ticks and On limit fields: the run-plan dialog only (run-plan-all has neither). On
   *  limit and Model are also off for a local model (no limit escape; the id is the model). */
  private tickField: HTMLElement;
  private limitField: HTMLElement;
  private modelField: HTMLElement;
  private choices: BackendChoice[] = [];
  /** The options as shown (the fake DOM of the tests has no `select.options`). */
  private shown: EngineOption[] = [];
  /** The engine was picked in Colony (picker change or remembered for the folder). */
  private explicit = false;
  /** The picked value to keep across a table refresh (a local model may not be listed yet). */
  private wanted = "";
  /** The backend table was read at least once. */
  private loaded = false;
  private reading = false;
  private readAgain = false;
  /** The open dialog's kind (null: closed), and its Start check. */
  private kind: "plan" | "queue" | "relaunch" | null = null;
  private recheck: (() => void) | null = null;

  constructor(private status: (msg: string) => void) {
    this.backend = h("select", { title: "Engine for this run (agent-kit run-plan --backend; also picks the vendor CLI for Open interactive), remembered for this folder" });
    this.onLimit = h("select", { title: "On a vendor usage limit, continue the next fresh tick on this engine (--on-limit; once per run)" });
    this.model = h("input", { type: "text", placeholder: "default model", title: "Optional model id (--model), remembered for this folder", class: "model" });
    this.note = h("span", { class: "hint run-note" });
    this.ticks = h("input", { type: "number", min: "1", max: "200", value: "10", title: "Max ticks", class: "num" });
    this.tickField = h("label", {}, h("span", { class: "dim" }, "Ticks"), this.ticks);
    this.limitField = h("label", {}, h("span", { class: "dim" }, "On limit"), this.onLimit);
    this.modelField = h("label", {}, h("span", { class: "dim" }, "Model"), this.model);
    this.el = h(
      "div",
      { class: "engine-bar" },
      h("label", {}, h("span", { class: "dim" }, "Engine"), this.backend),
      this.tickField,
      this.limitField,
      this.modelField,
    );
    this.setChoices([]);
    this.backend.addEventListener("change", () => {
      this.explicit = true;
      this.wanted = this.backend.value;
      this.renderNote();
      this.applyFields();
      const { backend, localModel } = splitEngine(this.backend.value);
      // A local model is remembered apart from the Model typed for the other engines.
      this.remember(localModel ? { backend, localModel } : { backend });
    });
    this.onLimit.addEventListener("change", () => this.remember({ onLimit: this.onLimit.value || null }));
    this.model.addEventListener("change", () => this.remember({ model: this.model.value.trim() || null }));
    this.ticks.addEventListener("change", () => this.remember({ maxTicks: Number(this.ticks.value) || null }));
    this.refreshChoices();
  }

  /**
   * Re-read the backend table, e.g. after an engine update changed what the kit knows, or on
   * window focus and when the run dialog opens: local models set up or removed meanwhile
   * appear or go. One read at a time; a request during a read reads once more after it.
   */
  refreshChoices() {
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    api.agentBackends().then(
      (c) => this.setChoices(c, true),
      () => {},
    ).finally(() => {
      this.reading = false;
      if (this.readAgain) {
        this.readAgain = false;
        this.refreshChoices();
      }
    });
  }

  /** The engine and model a run starts with: a local model is `--backend local --model <id>`
   *  (the Model field is not read for it); any other engine takes the Model field. */
  selection(): EngineSelection {
    const { backend, localModel } = splitEngine(this.backend.value);
    if (backend === "local") return { backend, model: localModel };
    return { backend, model: this.model.value.trim() || undefined };
  }

  /** The picked engine as shown (the Mission meta row): `Local · <label>` for a local model. */
  engineText(): string {
    const { backend, localModel } = splitEngine(this.backend.value);
    if (backend !== "local") return backend;
    const c = this.choices.find((x) => choiceValue(x) === this.backend.value);
    return `Local · ${c?.label || localModel || "model"}`;
  }

  /** Why the picked engine cannot start a run right now (a local model that does not fit, is
   *  gone, or an engine too old for local models), or null. */
  engineProblem(): string | null {
    const { backend, localModel } = splitEngine(this.backend.value);
    if (backend !== "local") return null;
    const c = this.choices.find((x) => choiceValue(x) === this.backend.value);
    if (!localModel) return c?.reason ?? "Pick a local model";
    if (!c) return `${localModel} is not in agent-kit models now`;
    return c.available ? null : (c.reason ?? `${localModel} cannot run now`);
  }

  private setChoices(choices: BackendChoice[], loaded = false) {
    this.choices = choices;
    if (loaded) this.loaded = true;
    // Without a choice made in Colony, the desktop's default agent (Omarchy) wins over claude.
    const sys = this.explicit ? undefined : choices.find((c) => c.systemDefault);
    const system = sys ? choiceValue(sys) : undefined;
    const keep = this.explicit ? this.wanted || this.backend.value || "claude" : (system ?? (this.backend.value || "claude"));
    const keepLimit = this.onLimit.value;
    const next = engineOptions(choices, keep, this.loaded);
    // The table is re-read on every focus and dialog open: rebuild the options only when they
    // changed, so an open dropdown is not replaced under the pointer.
    const same = next.length === this.shown.length && next.every((o, i) => JSON.stringify(o) === JSON.stringify(this.shown[i]));
    this.shown = next;
    if (!same) this.backend.replaceChildren(
      ...this.shown.map((o) => {
        const opt = h("option", { value: o.value, ...(o.title ? { title: o.title } : {}) }, o.text);
        if (o.disabled) opt.disabled = true;
        return opt;
      }),
    );
    const limitName = (id: string) => this.shown.find((o) => o.value === id)?.text ?? id;
    if (!same) this.onLimit.replaceChildren(h("option", { value: "" }, "stop"), ...limitIds(choices).map((id) => h("option", { value: id }, limitName(id))));
    this.backend.value = this.shown.some((o) => o.value === keep) ? keep : (this.shown.find((o) => !o.disabled)?.value ?? "claude");
    this.onLimit.value = keepLimit;
    this.renderNote();
    this.applyFields();
  }

  private renderNote() {
    const value = this.backend.value;
    const c = this.choices.find((x) => choiceValue(x) === value);
    const system = c?.systemDefault ? " · Omarchy default agent" : "";
    if (splitEngine(value).backend === "local") {
      const problem = this.engineProblem();
      const base = c?.note ?? this.shown.find((o) => o.value === value)?.title ?? "";
      const old = c?.needsEngine ? ": update it in Settings → Engine…" : "";
      this.note.textContent = `${base}${system}${problem ? ` · ${problem}${old}` : c?.state === "stopped" ? " · stopped: the run starts it first" : ""}`;
      this.note.classList.toggle("warn", !!problem);
      return;
    }
    const missing = c && !c.available ? ` · ${c.bin || "no agent CLI"} not found on PATH` : "";
    const old = c?.needsEngine ? ` · needs engine ${c.needsEngine} or newer: update it in Settings → Engine…` : "";
    this.note.textContent = c ? `${c.note}${system}${missing}${old}` : "";
    this.note.classList.toggle("warn", value === "cursor-agent" || !!(c && (!c.available || c.needsEngine)));
  }

  /** Which fields the form shows: Ticks and On limit for Run plan only, and neither On limit
   *  nor Model for a local model. Re-checks the open dialog's Start. */
  private applyFields() {
    const local = splitEngine(this.backend.value).backend === "local";
    const queue = this.kind !== null && this.kind !== "plan";
    this.tickField.hidden = queue;
    this.limitField.hidden = queue || local;
    this.modelField.hidden = local;
    this.recheck?.();
  }

  private remember(patch: Record<string, unknown>) {
    api.settingsSetWorkspace(patch).catch((e) => this.status(`Could not remember the engine: ${errText(e)}`));
  }

  /** Restore the engine choice remembered for the opened folder. */
  async loadWorkspace(root?: string) {
    try {
      const ws = await api.settingsWorkspace();
      // The folder's per-run token budget, for the run views (informational only).
      if (root) {
        const b = parseBudget(ws.tokenBudget);
        runs.setBudget(root, typeof b === "number" ? b : null);
        runs.setPreanswer(root, preanswerSetting(ws.preanswer));
      }
      // A local model is `backend: "local"` + `localModel`; it may not be listed yet (the
      // table is still being read) or any more: it stays picked, shown as such, never swapped.
      const want = ws.backend === "local" ? (ws.localModel ? `${LOCAL_PREFIX}${ws.localModel}` : "") : (ws.backend ?? "");
      if (want && (want.startsWith(LOCAL_PREFIX) || this.shown.some((o) => o.value === want))) {
        this.explicit = true;
        this.wanted = want;
        this.setChoices(this.choices);
      } else {
        // A folder with no remembered engine starts again from the desktop default.
        this.explicit = false;
        this.wanted = "";
        const sys = this.choices.find((c) => c.systemDefault);
        if (sys) this.backend.value = choiceValue(sys);
      }
      this.onLimit.value = ws.onLimit ?? "";
      this.model.value = ws.model ?? "";
      if (ws.maxTicks) this.ticks.value = String(ws.maxTicks);
      this.renderNote();
      this.applyFields();
    } catch (e) {
      this.status(`Settings: ${errText(e)}`);
    }
  }

  /** Start a driver run (opened folder unless `cwd`). The new run opens its own tab. */
  async start(cwd?: string): Promise<Run | undefined> {
    try {
      const sel = this.selection();
      const run = await runs.start({
        backend: sel.backend,
        maxTicks: Number(this.ticks.value) || 10,
        cwd,
        // The kit refuses --on-limit with --backend local: a local run never moves.
        onLimit: sel.backend === "local" ? undefined : this.onLimit.value || undefined,
        model: sel.model,
        origin: cwd ? "run-elsewhere" : "run-plan",
      });
      this.status(`Agent run #${run.id} started in ${run.name} (${run.backend})`);
      return run;
    } catch (e) {
      this.status(`Agent: ${errText(e)}`);
    }
  }

  /**
   * The run dialog: the engine form (Engine / Ticks / On limit / Model) with Start, over
   * the window like the Engine panel. `plan` names what Start runs; with no plan the form
   * still opens (the engine also picks the vendor CLI of Open interactive) but Start is off.
   */
  openDialog(o: { plan: string; onStarted?: (run: Run | undefined) => void }) {
    this.dialog({
      kind: "plan",
      title: "Run plan",
      lines: [o.plan ? `Runs the HANDOFF plan ${o.plan}. Each tick may run /git-staging; it never runs /git-prod.` : "HANDOFF names no active plan: agent-kit run-plan would stop with \u201cno active plan\u201d. The engine below still picks the CLI of Open interactive."],
      startLabel: "Start run",
      startTitle: "agent-kit run-plan --events ndjson on the active plan; the run opens as a tab with its transcript and gates",
      cancelLabel: o.plan ? "Cancel" : "Close",
      blocked: () => (o.plan ? this.engineProblem() : "no active plan"),
      onStart: async () => {
        // Start first, then tell the caller: inside `o.onStarted?.(…)` the argument is not
        // evaluated when there is no callback, so the run would never start.
        const run = await this.start();
        o.onStarted?.(run);
      },
    });
  }

  /**
   * The queue lightbox: the same run dialog and engine form for `agent-kit run-plan-all`
   * (Run queue, Relaunch with resolution), with only the fields run-plan-all honours:
   * Engine, Model and the resolution note (`--note`). No Ticks (one session) and no On
   * limit (agent_start refuses it for the queue). Start hands the form's values to
   * `onStart`, read when it is pressed.
   */
  openQueueDialog(q: QueueDialog) {
    const relaunch = q.kind === "relaunch";
    const extra: HTMLElement[] = [];
    let noteIn: HTMLTextAreaElement | null = null;
    const problemEl = h("div", { class: "hint warn run-problem" });
    if (q.note) {
      noteIn = h("textarea", {
        class: "run-queue-note",
        rows: relaunch ? "7" : "3",
        spellcheck: "false",
        "aria-label": "Resolution note",
        placeholder: relaunch ? "Your resolution note: what you did about each gate." : "Optional: context for the session (run-plan-all --note), never a gate answer.",
        title: "agent-kit run-plan-all --note: operator context after the command text, never a gate answer (a HITL_GATE: / HITL_REPLY: line is refused)",
      }) as HTMLTextAreaElement;
      noteIn.value = q.note.value;
      if (q.note.off) noteIn.disabled = true;
      extra.push(h("label", { class: "run-field" }, h("span", { class: "dim" }, relaunch ? "Resolution note (run-plan-all --note)" : "Note (run-plan-all --note, optional)"), noteIn));
      if (q.note.off) extra.push(h("div", { class: "hint" }, q.note.off));
    }
    extra.push(problemEl);
    const note = () => (noteIn && !noteIn.disabled ? noteIn.value : "");
    const blocked = () => this.engineProblem() ?? (noteIn && !noteIn.disabled ? queueNoteProblem(noteIn.value, relaunch) : null);
    this.dialog({
      kind: q.kind,
      title: relaunch ? "Relaunch with resolution" : "Run queue",
      lines: q.lines,
      extra,
      noteIn,
      problemEl,
      startLabel: relaunch ? "Relaunch queue" : "Start queue",
      startTitle: "agent-kit run-plan-all with the engine and model below; every gate still waits for you",
      cancelLabel: "Cancel",
      blocked,
      onStart: () => {
        const n = note().trim();
        const sel = this.selection();
        return q.onStart({ backend: sel.backend, model: sel.model, note: n || undefined });
      },
      onCancel: q.onCancel,
    });
  }

  /** The one run dialog both forms open (`#run-dialog`; a new one replaces the old). */
  private dialog(o: {
    kind: "plan" | "queue" | "relaunch";
    title: string;
    lines: string[];
    extra?: HTMLElement[];
    noteIn?: HTMLTextAreaElement | null;
    problemEl?: HTMLElement;
    startLabel: string;
    startTitle: string;
    cancelLabel: string;
    /** Why Start is off right now, or null. Re-read as the note changes. */
    blocked: () => string | null;
    onStart: () => unknown;
    onCancel?: () => void;
  }) {
    document.getElementById("run-dialog")?.remove();
    this.kind = o.kind;
    // Fresh local models (set up or removed since the last read); the picked one stays.
    this.refreshChoices();
    let done = false;
    const close = () => {
      done = true;
      overlay.remove();
      window.removeEventListener("keydown", onKey, true);
      if (this.recheck === check) {
        this.recheck = null;
        this.kind = null;
      }
    };
    const cancel = () => {
      if (done) return;
      close();
      o.onCancel?.();
    };
    const go = () => {
      if (done || start.disabled) return;
      // Blur first: a model typed then Enter still fires its change (remembered per folder).
      (document.activeElement as HTMLElement | null)?.blur?.();
      close();
      void o.onStart();
    };
    const onKey = (ev: KeyboardEvent) => {
      // Removed from outside (a folder switch, another dialog): drop the listener too.
      if (!document.body.contains(overlay)) return window.removeEventListener("keydown", onKey, true);
      // The focused field's tag when it is inside the dialog (a key sent to the window or
      // the document has no tag: Enter then starts, Escape cancels).
      const target = ev.target as HTMLElement | null;
      const tag = typeof target?.tagName === "string" && overlay.contains(target) ? target.tagName : "";
      const act = dialogKey(ev, tag);
      if (!act) return;
      ev.preventDefault();
      ev.stopPropagation();
      act === "start" ? go() : cancel();
    };
    const start = h("button", { class: "primary", "data-act": "run-start", title: o.startTitle }, o.startLabel);
    start.addEventListener("click", go);
    const cancelBtn = h("button", { "data-act": "run-cancel" }, o.cancelLabel);
    cancelBtn.addEventListener("click", cancel);
    const check = () => {
      const why = o.blocked();
      start.disabled = !!why;
      start.title = why ? `${o.startTitle} (off: ${why})` : o.startTitle;
      if (o.problemEl) {
        o.problemEl.textContent = o.noteIn && why ? why : "";
        o.problemEl.hidden = !o.problemEl.textContent;
      }
    };
    o.noteIn?.addEventListener("input", check);
    // The engine can change while the dialog is open (the picker, a table refresh): the fields
    // and Start follow it.
    this.recheck = check;
    this.applyFields();
    const box = h(
      "div",
      { class: "engine-box run-box", role: "dialog", "aria-modal": "true", "aria-label": o.title },
      h("strong", {}, o.title),
      ...o.lines.map((l) => h("div", { class: "dim small run-line", title: l }, l)),
      this.el,
      this.note,
      ...(o.extra ?? []),
      h("div", { class: "engine-actions" }, start, cancelBtn, h("span", { class: "hint run-keys" }, o.noteIn && !o.noteIn.disabled ? NOTE_KEYS_HINT : KEYS_HINT)),
    );
    const overlay = h("div", { id: "run-dialog", "data-kind": o.kind }, box);
    // Cancel on a click on the backdrop only: a text selection dragged out of the Note ends
    // its click on the backdrop and must not discard the note.
    let downOnBackdrop = false;
    overlay.addEventListener("mousedown", (ev) => (downOnBackdrop = ev.target === overlay));
    overlay.addEventListener("click", (ev) => ev.target === overlay && downOnBackdrop && cancel());
    window.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    (start.disabled ? (o.noteIn && !o.noteIn.disabled ? o.noteIn : this.backend) : start).focus();
  }

  async startElsewhere() {
    const picked = await open({ directory: true, multiple: false, title: "Run the active plan of this folder" });
    if (typeof picked === "string") return this.start(picked);
  }
}

/** Answer controls for one gate (transcript, Inbox and Mission view). */
export function gateControls(gate: Gate, onError: (msg: string) => void): HTMLElement[] {
  const send = (reply: number | string, shown: string) => runs.reply(gate.runId, gate.askId, reply, shown).catch((e) => onError(errText(e)));
  const buttons = gate.labels.map((label, i) => {
    const b = h("button", { class: i === 0 ? "primary" : "" }, `${i + 1}. ${label}`);
    b.dataset.reply = String(i + 1);
    b.addEventListener("click", () => void send(i + 1, `${i + 1} | ${label}`));
    return b;
  });
  const free = h("input", { type: "text", placeholder: "Other answer (free text)" });
  const freeBtn = h("button", {}, "Send");
  const sendFree = () => {
    const v = free.value.trim();
    if (v) void send(v, v);
  };
  freeBtn.addEventListener("click", sendFree);
  free.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") sendFree();
  });
  return [
    h("div", { class: "gate-title" }, `Decision needed · ${gate.askId}`),
    h("div", { class: "gate-buttons" }, ...buttons),
    h("div", { class: "panel-row" }, free, freeBtn),
  ];
}
