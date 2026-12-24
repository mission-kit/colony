// Agent tab: one center tab per driver run, with a readable transcript built from the
// driver NDJSON events (kit docs/driver-events-protocol.md): assistant text as prose,
// tool calls collapsible with their results, thinking folded, each tick's
// LOOP_TICK_RESULT as a summary card and HITL gates inline with answer buttons that go
// to this run's stdin through runs.reply (the same relay as the Inbox). The raw event log
// stays one click away.
import { errText, h, type TickReview } from "./api";
import { gateControls } from "./agent";
import { ContextStrip } from "./contextstrip";
import { cardEnters, queueCard, runState } from "./drivermotion";
import { icon, oneShot, stateMark } from "./icons";
import { type Align, type Block, type ListItem, linkKind, parseBlocks, parseInline } from "./markdown";
import { type Ev, modelLoading, modelLoadingText, queuePosition, queueState, type Run, type RunItem, runLabel, runs, runTokens } from "./runs";
import { iconBtn, pill } from "./ui";

const RESULT_MAX = 6000;

export interface TranscriptHost {
  openRepoFile(rel: string, root: string): void;
  showReview(review: TickReview): void;
  status(msg: string): void;
  /** Open an absolute path (a context source) in the operator's editor. */
  openInEditor(path: string): void;
  /** Open the event log Colony stored for this run, in an editor tab. */
  openRunLog(runId: number): void;
}

/** A link in rendered markdown: `kind` from linkKind ("repo" or "web"). Without a handler
 *  (transcripts) a link shows its text with the address as its tooltip. */
export type MdLinkHandler = (href: string, kind: "repo" | "web") => void;

function linkNode(text: string, href: string, onLink?: MdLinkHandler): HTMLElement {
  const kind = linkKind(href);
  if (!onLink || !kind) return h("span", { class: "md-link-text", title: href }, ...inlineMd(text));
  // No href: the webview never navigates; a repo file opens in Colony, a web address opens in the system browser (./browser.ts).
  const a = h("a", { class: "md-link", role: "link", tabindex: "0", title: kind === "web" ? `${href}\nClick to open in your browser` : href }, ...inlineMd(text));
  a.addEventListener("click", () => onLink(href, kind));
  a.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") onLink(href, kind);
  });
  return a;
}

/** Inline markdown subset (code, bold, links) as DOM nodes: text nodes and h() elements only. */
export function inlineMd(text: string, onLink?: MdLinkHandler): Node[] {
  return parseInline(text).map((x) =>
    x.t === "code" ? h("code", {}, x.text) : x.t === "strong" ? h("strong", {}, ...inlineMd(x.text, onLink)) : x.t === "link" ? linkNode(x.text, x.href, onLink) : document.createTextNode(x.text),
  );
}

/** The same text without the inline markers, for a `title` tooltip. */
export function plainMd(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
}

/** Nested ul / ol from the flat list items (depth from the indentation). */
function listEl(items: ListItem[], onLink?: MdLinkHandler): HTMLElement {
  // An ordered list starts at its first item's number (a list may start at 3).
  const make = (it: ListItem) => (it.ordered ? h("ol", it.n && it.n !== 1 ? { start: String(it.n) } : {}) : h("ul"));
  const root = make(items[0] ?? { depth: 0, ordered: false, text: "" });
  const stack: { depth: number; el: HTMLElement }[] = [{ depth: items[0]?.depth ?? 0, el: root }];
  for (const it of items) {
    while (stack.length > 1 && stack[stack.length - 1].depth > it.depth) stack.pop();
    const top = stack[stack.length - 1];
    if (it.depth > top.depth) {
      const sub = make(it);
      (top.el.lastElementChild ?? top.el).append(sub);
      stack.push({ depth: it.depth, el: sub });
    }
    stack[stack.length - 1].el.append(h("li", {}, ...inlineMd(it.text, onLink)));
  }
  return root;
}

function tableEl(head: string[], align: Align[], rows: string[][], onLink?: MdLinkHandler): HTMLElement {
  const cell = (tag: "th" | "td", text: string, k: number) => h(tag, align[k] ? { class: `al-${align[k]}` } : {}, ...inlineMd(text, onLink));
  return h(
    "div",
    { class: "md-table-wrap" },
    h("table", { class: "md-table" }, h("thead", {}, h("tr", {}, ...head.map((c, k) => cell("th", c, k)))), h("tbody", {}, ...rows.map((r) => h("tr", {}, ...r.map((c, k) => cell("td", c, k)))))),
  );
}

/** Render parsed blocks. `doc`: a document (plan, HANDOFF) keeps its heading levels; a
 *  transcript shows every heading as a small h4. */
export function renderBlocks(blocks: Block[], opts: { doc?: boolean; onLink?: MdLinkHandler } = {}): HTMLElement[] {
  const { onLink } = opts;
  return blocks.map((b) => {
    switch (b.t) {
      case "heading":
        return h(opts.doc ? (`h${b.level}` as "h1") : "h4", {}, ...inlineMd(b.text, onLink));
      case "para":
        return h("p", {}, ...inlineMd(b.text, onLink));
      case "list":
        return listEl(b.items, onLink);
      case "code":
        return h("pre", b.lang ? { "data-lang": b.lang } : {}, b.text);
      case "table":
        return tableEl(b.head, b.align, b.rows, onLink);
      case "quote":
        return h("blockquote", {}, ...inlineMd(b.text, onLink));
      case "rule":
        return h("hr");
    }
  });
}

/** Prose block: paragraphs, lists, headings, tables, quotes, fenced code (./markdown.ts). */
export function prose(text: string, opts: { doc?: boolean; onLink?: MdLinkHandler } = {}): HTMLElement {
  return h("div", { class: "prose" }, ...renderBlocks(parseBlocks(text), opts));
}

function toolArg(input: Ev | undefined): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? input.query ?? "";
  return String(v).replace(/\s+/g, " ").slice(0, 200);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : (c?.text ?? (c?.type ? `[${c.type}]` : "")))).join("\n");
  return content == null ? "" : JSON.stringify(content);
}

export class AgentTab {
  readonly el: HTMLElement;
  private tr = h("div", { class: "tr" });
  private raw = h("div", { class: "ag-log", hidden: "" });
  private chip = h("span", { class: "chip" });
  private title = h("span", { class: "run-title" });
  /** Tokens the run reported (driver protocol 1.3.0) against the folder's budget. */
  private usage = h("span", { class: "run-usage mono small" });
  private stopBtn = h("button", { title: "Send {type:stop} at the open gate (the run ends, exit 4)" }, "Stop at gate");
  private killBtn = h("button", { title: "Terminate the run now" }, "Kill");
  private rawBtn = h("button", { class: "toggle", title: "Show the raw driver event log" }, "Raw log");
  private tools = new Map<string, HTMLElement>();
  private gates = new Map<string, HTMLElement>();
  /** The model start line of each tick (`model_loading` repeats while it loads: one line,
   *  updated in place, also when the stored transcript is replayed). */
  private loadingLines = new Map<string, HTMLElement>();
  private stderrGroup: { el: HTMLElement; body: HTMLElement; n: number } | null = null;
  private off: () => void;
  readonly context: ContextStrip;

  constructor(readonly run: Run, private host: TranscriptHost) {
    this.context = new ContextStrip(run.root, run.backend, (p) => host.openInEditor(p));
    const gotoGate = h("button", { class: "icon", title: "Jump to the open gate" }, "‖ gate");
    gotoGate.addEventListener("click", () => this.scrollToGate());
    const logBtn = iconBtn("flight-log", "", () => host.openRunLog(run.id), { title: "Open the event log file of this run (stored on this computer only)", "aria-label": "Open the event log file of this run" });
    this.el = h(
      "div",
      { class: "run-view" },
      h("div", { class: "run-head" }, this.chip, this.title, this.usage, h("span", { class: "spacer" }), gotoGate, this.rawBtn, logBtn, this.stopBtn, this.killBtn),
      this.context.el,
      h("div", { class: "run-body" }, this.tr, this.raw),
    );
    this.el.dataset.run = String(run.id);
    this.stopBtn.addEventListener("click", () => runs.stop(run.id).catch((e) => this.error(errText(e))));
    this.killBtn.addEventListener("click", () => runs.kill(run.id).catch((e) => this.error(errText(e))));
    this.rawBtn.addEventListener("click", () => {
      const show = this.raw.hidden;
      this.raw.hidden = !show;
      this.tr.hidden = show;
      this.rawBtn.classList.toggle("on", show);
      if (show) this.renderRaw();
    });
    for (const item of run.items) this.add(item, false);
    for (const row of run.rows) this.raw.append(h("div", { class: `ag-row ${row.cls}` }, row.text));
    this.renderHead();
    this.off = runs.on((c) => {
      if (c.run.id !== run.id) return;
      if (c.kind === "item") this.add(c.item, true);
      else if (c.kind === "row" && !this.raw.hidden) this.raw.append(h("div", { class: `ag-row ${c.row.cls}` }, c.row.text));
      else if (c.kind === "gate" || c.kind === "state") {
        this.renderHead();
        this.syncGates();
      }
    });
  }

  dispose() {
    this.off();
    this.el.remove();
  }

  private renderRaw() {
    this.raw.replaceChildren(...this.run.rows.map((row) => h("div", { class: `ag-row ${row.cls}` }, row.text)));
    this.raw.scrollTop = this.raw.scrollHeight;
  }

  private renderHead() {
    const r = this.run;
    const state = runState(r);
    // Stopped by request reuses the done chip colours: a clean end, not a failure.
    this.chip.className = `chip chip-${state === "stopped" ? "done" : state}`;
    const text = r.gate ? "waiting for you" : r.running ? (r.loading ? `loading ${r.loading.model}…` : "running") : state === "stopped" ? `stopped · exit ${r.exitCode ?? "(signal)"}` : `exited ${r.exitCode ?? "(signal)"}`;
    // The chip updates in place on every run event: the mark is rebuilt on a state change only,
    // and then the mark and the label crossfade in (ADR point 5; not on the first render).
    if (this.chip.dataset.state !== state) {
      const parts = [stateMark("run", state, { key: `run:${r.id}` }), h("span", {}, text)];
      if (this.chip.dataset.state !== undefined) for (const p of parts) oneShot(p, "state-fade");
      this.chip.replaceChildren(...parts);
      this.chip.dataset.state = state;
    } else (this.chip.lastChild as HTMLElement).textContent = text;
    this.title.textContent = runLabel(r);
    this.title.title = r.cmd;
    const t = runTokens(r);
    this.usage.textContent = t.short;
    this.usage.title = `${t.text}. The budget only informs: it never stops the run or answers a gate.`;
    this.usage.dataset.budget = t.state;
    this.usage.classList.toggle("over", t.state === "over");
    this.stopBtn.disabled = !r.gate;
    this.killBtn.disabled = !r.running;
  }

  scrollToGate() {
    const g = this.run.gate && this.gates.get(this.run.gate.askId);
    g?.scrollIntoView({ block: "center" });
  }

  private error(text: string) {
    this.append(h("div", { class: "tr-line ag-err" }, text), true);
  }

  private append(el: HTMLElement, follow: boolean) {
    const body = this.tr.parentElement;
    const near = !body || body.scrollHeight - body.scrollTop - body.clientHeight < 160;
    if (!el.classList.contains("tr-stderr")) this.stderrGroup = null;
    this.tr.append(el);
    while (this.tr.childElementCount > 4000) this.tr.firstElementChild?.remove();
    if (follow && near && body) body.scrollTop = body.scrollHeight;
  }

  /** A driver event's card or row, with the one-shot enter on a live append the operator can
   *  see (ADR point 5); the stored transcript replayed by the constructor never animates. */
  private card(el: HTMLElement, type: string, live: boolean) {
    // offsetParent is null while this tab, or the transcript behind Raw log, is hidden.
    if (cardEnters(type, live, live && this.tr.offsetParent !== null)) oneShot(el, "tr-enter");
    this.append(el, live);
  }

  private add(item: RunItem, live: boolean) {
    switch (item.kind) {
      case "ev":
        return this.event(item.ev, live);
      case "raw":
        return this.append(h("div", { class: "tr-line ag-dim" }, item.line), live);
      case "stderr": {
        if (!this.stderrGroup) {
          const body = h("pre", { class: "tr-stderr-body" });
          const sum = h("summary", {}, "stderr");
          const el = h("details", { class: "tr-stderr" }, sum, body);
          this.stderrGroup = { el, body, n: 0 };
          this.append(el, live);
        }
        const g = this.stderrGroup;
        g.n += 1;
        g.body.append(`${item.line}\n`);
        (g.el.firstElementChild as HTMLElement).textContent = `stderr · ${g.n} line${g.n === 1 ? "" : "s"} (terminal text, not part of the protocol)`;
        return;
      }
      case "review": {
        const n = item.review.files.length;
        const btn = h("button", { class: "link" }, `Review tick ${item.review.tick}`);
        btn.addEventListener("click", () => this.host.showReview(item.review));
        return this.append(h("div", { class: "tr-line tr-review" }, icon("review", "btn-icon tr-icon"), ` ${n} file${n === 1 ? "" : "s"} changed${item.review.finished ? "" : " (tick did not finish)"} · `, btn), live);
      }
      case "reply": {
        const card = this.gates.get(item.askId);
        if (item.by === "policy") {
          if (card) this.closeGate(card, `Pre-answered by policy: ${item.shown}`, "answered");
          return this.append(h("div", { class: "tr-line ag-reply" }, `↩ policy pre-answer ${item.askId}: ${item.shown}`), live);
        }
        if (card) this.closeGate(card, `Answered: ${item.shown}`, "answered");
        return this.append(h("div", { class: "tr-line ag-reply" }, `↩ you answered ${item.askId}: ${item.shown}`), live);
      }
      case "error":
        return this.error(item.text);
      case "exit":
        this.syncGates();
        return this.append(h("div", { class: "tr-line ag-dim" }, `process exited ${item.code ?? "(signal)"}`), live);
    }
  }

  private event(ev: Ev, live: boolean) {
    switch (ev.type) {
      case "run_start":
        return this.card(
          h("div", { class: "tr-card tr-start" }, h("strong", { class: "tr-start-title" }, icon("play", "btn-icon tr-icon"), ` ${ev.plan || "run"}`), h("span", { class: "dim" }, ` · ${ev.backend} · ${ev.pending} pending · max ${ev.maxTicks} ticks · protocol ${ev.protocol} · HITL ${ev.hitl}`)),
          ev.type,
          live,
        );
      case "tick_start": {
        const log = h("button", { class: "link", title: "Open the tick log" }, String(ev.log ?? ""));
        log.addEventListener("click", () => ev.log && this.host.openRepoFile(String(ev.log), this.run.root));
        return this.card(h("div", { class: "tr-tick" }, h("span", {}, `Tick ${ev.tick}/${ev.maxTicks}`), h("span", { class: "dim" }, ` · ${ev.pending} pending · ${ev.backend ?? this.run.backend} · `), log), ev.type, live);
      }
      case "agent_event":
        return this.agentEvent(ev.event ?? {}, live);
      case "agent_text":
        return this.append(h("div", { class: "tr-line ag-dim mono" }, String(ev.text ?? "")), live);
      case "hitl_gate":
        return this.gate(ev, live);
      case "tick_end":
        return this.tickEnd(ev, live);
      case "log": {
        const cls = ev.level === "error" ? "ag-err" : ev.level === "warn" ? "ag-warn" : "ag-dim";
        return this.append(h("div", { class: `tr-line ${cls}` }, String(ev.message ?? "")), live);
      }
      case "model_loading":
        return this.modelLoading(ev, live);
      case "run_end":
        this.syncGates();
        return this.card(
          h("div", { class: `tr-card tr-end ${ev.exitCode === 0 ? "ok" : "bad"}` }, h("strong", {}, `■ Run ended · ${ev.reason}`), h("span", { class: "dim" }, ` · exit ${ev.exitCode} · ${ev.ticks} tick${ev.ticks === 1 ? "" : "s"} · ${ev.pending} pending${ev.planExhausted ? " · plan exhausted" : ""}`)),
          ev.type,
          live,
        );
      case "queue_state":
        return this.queueCard(ev, live);
      default:
        return this.append(h("div", { class: "tr-line ag-dim mono" }, JSON.stringify(ev)), live);
    }
  }

  private agentEvent(e: Ev, live: boolean) {
    if (e.type === "system") {
      if (e.subtype === "init") this.append(h("div", { class: "tr-line ag-dim" }, `◆ session${e.model ? ` · ${e.model}` : ""}${e.session_id ? ` · ${String(e.session_id).slice(0, 8)}` : ""}`), live);
      return;
    }
    if (e.type === "assistant" && Array.isArray(e.message?.content)) {
      for (const c of e.message.content as Ev[]) {
        if (c.type === "text" && String(c.text ?? "").trim()) this.append(h("div", { class: "tr-msg" }, prose(String(c.text))), live);
        else if (c.type === "thinking" && String(c.thinking ?? "").trim()) {
          this.append(h("details", { class: "tr-think" }, h("summary", {}, "Thinking"), prose(String(c.thinking))), live);
        } else if (c.type === "tool_use") {
          const arg = toolArg(c.input);
          const sum = h("summary", {}, h("span", { class: "tool-name" }, `› ${c.name ?? "tool"}`), h("span", { class: "tool-arg" }, arg));
          const input = h("pre", { class: "tool-input" }, JSON.stringify(c.input ?? {}, null, 2).slice(0, RESULT_MAX));
          const el = h("details", { class: "tr-tool" }, sum, input);
          if (c.id) this.tools.set(String(c.id), el);
          this.append(el, live);
        }
      }
      return;
    }
    if (e.type === "user") {
      const content = e.message?.content;
      if (e.isReplay) {
        const text = resultText(content);
        return this.append(h("div", { class: "tr-line ag-reply" }, `↩ ${text}`), live);
      }
      if (Array.isArray(content)) {
        for (const c of content as Ev[]) {
          if (c.type !== "tool_result") continue;
          const text = resultText(c.content);
          const tool = c.tool_use_id ? this.tools.get(String(c.tool_use_id)) : undefined;
          const out = h("pre", { class: `tool-result ${c.is_error ? "err" : ""}` }, text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n… (${text.length - RESULT_MAX} more characters in the tick log)` : text || "(no output)");
          if (tool) {
            tool.append(out);
            if (c.is_error) tool.classList.add("err");
            tool.classList.add("done");
          } else this.append(h("details", { class: "tr-tool done" }, h("summary", {}, "tool result"), out), live);
        }
      }
      return;
    }
    if (e.type === "result") {
      const bits = [`■ agent result ${e.subtype ?? ""}`.trim()];
      if (typeof e.num_turns === "number") bits.push(`${e.num_turns} turns`);
      if (typeof e.duration_ms === "number") bits.push(`${Math.round(e.duration_ms / 1000)} s`);
      return this.append(h("div", { class: `tr-line ${e.is_error ? "ag-err" : "ag-dim"}` }, bits.join(" · ")), live);
    }
  }

  private gate(ev: Ev, live: boolean) {
    const askId = String(ev.askId);
    const card = h("div", { class: "gate tr-gate" }, h("div", { class: "inbox-line" }, String(ev.line ?? "")));
    card.dataset.ask = askId;
    card.dataset.run = String(this.run.id);
    this.gates.set(askId, card);
    this.card(card, "hitl_gate", live);
    this.syncGates();
    if (live) requestAnimationFrame(() => card.scrollIntoView({ block: "nearest" }));
  }

  /** Live controls only on the gate the run still waits for; the others say how they ended. */
  private syncGates() {
    for (const [askId, card] of this.gates) {
      if (card.classList.contains("answered") || card.classList.contains("closed")) continue;
      const open = this.run.gate?.askId === askId;
      if (open && !card.querySelector(".gate-buttons")) {
        card.prepend(...gateControls(this.run.gate!, (msg) => this.error(msg)));
      } else if (!open && card.querySelector(".gate-buttons")) {
        this.closeGate(card, "Closed without an answer from Colony (tick ended or run stopped)", "closed");
      } else if (!open && !this.run.running) {
        this.closeGate(card, "Closed (run ended)", "closed");
      }
    }
  }

  private closeGate(card: HTMLElement, text: string, cls: string) {
    for (const el of [...card.querySelectorAll(".gate-title, .gate-buttons, .panel-row")]) el.remove();
    card.classList.add(cls);
    card.prepend(h("div", { class: "gate-title" }, `${card.dataset.ask} · ${text}`));
  }

  private tickEnd(ev: Ev, live: boolean) {
    const result = ev.result && typeof ev.result === "object" ? (ev.result as Ev) : null;
    const kind = String(result?.kind ?? (ev.stop ? "stopped" : "no result"));
    const lines: (HTMLElement | string)[] = [
      h("div", { class: "tr-sum-head" }, h("span", { class: `chip chip-${ev.exitCode === 0 ? "done" : "failed"}` }, kind), h("strong", {}, ` Tick ${ev.tick} ended`), h("span", { class: "dim" }, ` · exit ${ev.exitCode} · pending ${ev.pendingBefore} → ${ev.pendingAfter} · ${ev.backend ?? ""}`)),
    ];
    if (result?.line) lines.push(h("div", { class: "mono tr-result-line" }, String(result.line)));
    if (result?.reason) lines.push(h("div", { class: "dim" }, String(result.reason)));
    if (Array.isArray(ev.replies) && ev.replies.length) lines.push(h("div", { class: "dim" }, `Replies: ${ev.replies.map((r: Ev) => r.line ?? `${r.askId} ${r.label ?? r.reply}`).join(" · ")}`));
    if (ev.stop) lines.push(h("div", { class: "ag-warn" }, `Stop: ${ev.stop.cause}${ev.stop.message ? ` (${ev.stop.message})` : ""}`));
    if (ev.limit) lines.push(h("div", { class: "ag-warn" }, `Usage limit: ${ev.limit.source}${ev.limit.detail ? ` · ${ev.limit.detail}` : ""}`));
    this.card(h("div", { class: "tr-card tr-sum" }, ...lines), "tick_end", live);
  }

  /** `queue_state` (driver protocol 1.2.0) as a card: the event's own status mark, `cursor + 1
   *  of total` and the current plan (ADR point 6). Built from the event, not from run.queue,
   *  which already holds the newest state: each card records the queue as it was then. */
  /** Driver protocol 1.6.0: a stopped local model starting before the tick's agent runs. */
  private modelLoading(ev: Ev, live: boolean) {
    const l = modelLoading(ev);
    if (!l) return this.append(h("div", { class: "tr-line ag-dim mono" }, JSON.stringify(ev)), live);
    const key = `${l.tick}:${l.model}`;
    const cls = `tr-line tr-loading ${l.phase === "failed" ? "ag-err" : l.phase === "ready" ? "ag-dim" : "ag-warn"}`;
    const text = modelLoadingText(l);
    const el = this.loadingLines.get(key);
    if (el && el.isConnected !== false) {
      el.className = cls;
      el.dataset.phase = l.phase;
      el.textContent = text;
      return;
    }
    const line = h("div", { class: cls, "data-phase": l.phase, title: "agent-kit is starting this local model before the tick (driver protocol 1.6.0 model_loading)" }, text);
    this.loadingLines.set(key, line);
    this.append(line, live);
  }

  private queueCard(ev: Ev, live: boolean) {
    const q = queueState(ev);
    if (!q) return this.append(h("div", { class: "tr-line ag-dim mono" }, JSON.stringify(ev)), live);
    const c = queueCard(q.status);
    const el = h(
      "div",
      { class: "tr-card tr-queue" },
      pill(c.label, c.tone, stateMark("queue", c.state, { still: true })),
      h("strong", {}, ` Queue ${queuePosition(q)}`),
      h("span", { class: "dim" }, `${q.current ? ` · ${q.current}` : ""}${q.status ? ` · ${q.status}` : ""}`),
    );
    el.dataset.status = c.state;
    el.dataset.cursor = String(q.cursor ?? "");
    this.card(el, ev.type, live);
  }
}
