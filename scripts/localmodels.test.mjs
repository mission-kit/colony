// Local models in the engine picker (src/agent.ts, agent.rs `agent_backends`): each model of
// `agent-kit models --json` is one option `Local · <label> (<source>, <state>)` whose value is
// `local:<kit id>`, i.e. `--backend local --model <id>`. Running and stopped models are
// picked (a stopped one starts on run), a model that does not fit is disabled with the reason,
// an older engine shows one disabled placeholder. A local pick hides Model and On limit and
// passes neither (the id is the model; the kit refuses --on-limit with local), is remembered
// for the folder as `backend: "local"` + `localModel`, and stays picked while the table is
// re-read (a removed model is shown as gone and blocks Start, never swapped for another
// engine). The `model_loading` event (driver protocol 1.6.0) reads as one loading line.
// The window runs the same picker in the COLONY_SMOKE step `local-models` (src/main.ts).
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { elements, setInvoke } from "./test-dom.mjs";

globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const NOTE = "A model on this machine through pi (agent-kit models); explicit-only";
const row = (id, extra = {}) => ({ id, bin: id, available: true, note: `${id} note`, needsEngine: null, ...extra });
const local = (model, label, source, state, available, extra = {}) => ({ id: "local", bin: "pi", available, note: `${label} (${model}) · ${source} · ${NOTE}`, needsEngine: null, model, label, source, state, ...extra });
const TABLE = [
  row("claude"),
  row("codex"),
  row("cursor-agent", { available: false }),
  row("openrouter"),
  row("auto"),
  local("omarchy:qwen3.8-27b-gufo", "Qwen3.8 27B", "omarchy", "running", true),
  local("omarchy:gemma-4-12b", "Gemma 4 12B", "omarchy", "stopped", true),
  local("omarchy:inkling-2-mini-gufo", "Inkling 2 Mini", "omarchy", "not-fit", false, { reason: "Not enough memory" }),
  local("ollama:llama3.1:8b", "llama3.1:8b", "ollama", "running", true),
];

let table = TABLE;
let settings = {};
const invoked = [];
setInvoke(async (cmd, args) => {
  invoked.push([cmd, args]);
  if (cmd === "agent_backends") return table;
  if (cmd === "settings_set_workspace") {
    for (const [k, v] of Object.entries(args.patch)) v === null ? delete settings[k] : (settings[k] = v);
    return settings;
  }
  if (cmd === "settings_workspace") return settings;
  if (cmd === "agent_start") return { id: 7, cmd: "agent-kit run-plan", root: "/r", backend: args.backend, command: "run-plan" };
  throw new Error(`unexpected invoke ${cmd}`);
});
const { RunControls, engineOptions, splitEngine, localOptionText, limitIds, choiceValue, LOCAL_PREFIX } = await import("../src/agent.ts");
const { modelLoading, modelLoadingText } = await import("../src/runs.ts");

const flush = () => new Promise((r) => setTimeout(r, 0));
const shownLabels = (c) => c.el.children.filter((l) => !l.hidden).map((l) => l.children[0].textContent);
const options = (c) => c.backend.children.map((o) => ({ value: o.attributes.value, text: o.textContent, disabled: o.disabled }));
const change = (el, v) => {
  el.value = v;
  el.dispatchEvent({ type: "change" });
};
const dialog = () => document.body.children.find((n) => n.attributes.id === "run-dialog") ?? null;
const byAct = (act) => elements(document.body).find((e) => e.dataset.act === act);

test("a local model's value is local:<kit id>, the id keeping its own colons", () => {
  assert.equal(LOCAL_PREFIX, "local:");
  assert.deepEqual(splitEngine("local:ollama:llama3.1:8b"), { backend: "local", localModel: "ollama:llama3.1:8b" });
  assert.deepEqual(splitEngine("claude"), { backend: "claude" });
  assert.deepEqual(splitEngine("local"), { backend: "local" });
  assert.equal(choiceValue(TABLE[5]), "local:omarchy:qwen3.8-27b-gufo");
  assert.equal(choiceValue(TABLE[0]), "claude");
  assert.equal(choiceValue({ id: "local", needsEngine: "driver protocol 1.6.0" }), "local");
});

test("each local model shows its state: running, stopped (starts on run), not-fit disabled with the reason", () => {
  assert.equal(localOptionText(TABLE[5]), "Local · Qwen3.8 27B (Omarchy, running)");
  assert.equal(localOptionText(TABLE[6]), "Local · Gemma 4 12B (Omarchy, stopped, starts on run)");
  assert.equal(localOptionText(TABLE[7]), "Local · Inkling 2 Mini (Omarchy, doesn't fit: Not enough memory)");
  assert.equal(localOptionText(TABLE[8]), "Local · llama3.1:8b (Ollama, running)");
  assert.equal(localOptionText(local("ollama:x:1", "x:1", "ollama", "running", false, { reason: "pi not on PATH" })), "Local · x:1 (Ollama, pi not on PATH)");
  assert.equal(localOptionText({ id: "local", available: false, needsEngine: "driver protocol 1.6.0" }), "Local models (needs a newer engine)");
  assert.equal(localOptionText({ id: "local", available: false, needsEngine: null, reason: "no answer" }), "Local models (unavailable)");

  const opts = engineOptions(TABLE);
  assert.deepEqual(opts.map((o) => o.value), ["claude", "codex", "cursor-agent", "openrouter", "auto", "local:omarchy:qwen3.8-27b-gufo", "local:omarchy:gemma-4-12b", "local:omarchy:inkling-2-mini-gufo", "local:ollama:llama3.1:8b"]);
  assert.deepEqual(opts.filter((o) => o.disabled).map((o) => o.value), ["local:omarchy:inkling-2-mini-gufo"], "only the model that does not fit is off");
  assert.equal(opts[2].text, "cursor-agent (not on PATH)");
  assert.equal(opts[3].text, "OpenRouter");
  assert.ok(opts[7].title.includes("Not enough memory"), opts[7].title);
  // An older engine: one disabled placeholder that names what it needs.
  const old = engineOptions([row("claude"), { id: "local", bin: "pi", available: false, note: NOTE, needsEngine: "driver protocol 1.6.0", reason: "needs an engine with driver protocol 1.6.0 or newer (current 1.5.0)" }]);
  assert.deepEqual(old[1], { value: "local", text: "Local models (needs a newer engine)", disabled: true, title: `${NOTE} · needs an engine with driver protocol 1.6.0 or newer (current 1.5.0)` });
  // Before the table arrives: the plain engines, no local row.
  assert.deepEqual(engineOptions([]).map((o) => o.value), ["claude", "codex", "cursor-acp", "cursor-agent", "openrouter", "auto"]);
  // A picked local model that is not listed stays, disabled: checking while unread, gone after.
  assert.deepEqual(engineOptions([], "local:omarchy:gone", false).at(-1), { value: "local:omarchy:gone", text: "Local · omarchy:gone (checking…)", disabled: true, title: "Reading the local models…" });
  assert.equal(engineOptions(TABLE, "local:omarchy:gone").at(-1).text, "Local · omarchy:gone (not found now)");
  assert.equal(engineOptions(TABLE, "local:omarchy:gemma-4-12b").length, TABLE.length, "a listed pick adds nothing");
});

test("On limit never offers local or auto", () => {
  assert.deepEqual(limitIds(TABLE), ["claude", "codex", "cursor-agent", "openrouter"]);
  assert.deepEqual(limitIds([]), ["claude", "codex", "cursor-acp", "cursor-agent", "openrouter"]);
});

test("picking a local model hides Model and On limit, starts --backend local --model <id> with no --on-limit, and is remembered", async () => {
  table = TABLE;
  settings = {};
  const c = new RunControls(() => {});
  await flush();
  assert.deepEqual(options(c).filter((o) => o.value.startsWith("local:")).map((o) => o.text), [
    "Local · Qwen3.8 27B (Omarchy, running)",
    "Local · Gemma 4 12B (Omarchy, stopped, starts on run)",
    "Local · Inkling 2 Mini (Omarchy, doesn't fit: Not enough memory)",
    "Local · llama3.1:8b (Ollama, running)",
  ]);
  assert.ok(options(c).find((o) => o.value === "local:omarchy:inkling-2-mini-gufo").disabled);
  assert.deepEqual(c.onLimit.children.map((o) => o.attributes.value), ["", "claude", "codex", "cursor-agent", "openrouter"]);
  // A cloud engine first: its On limit and Model are set and go with the run.
  change(c.backend, "codex");
  change(c.onLimit, "claude");
  change(c.model, "gpt-5.1");
  assert.deepEqual(c.selection(), { backend: "codex", model: "gpt-5.1" });
  // The local model: the id is the model, On limit is off (the kit refuses it).
  change(c.backend, "local:omarchy:gemma-4-12b");
  assert.deepEqual(c.selection(), { backend: "local", model: "omarchy:gemma-4-12b" });
  assert.equal(c.engineText(), "Local · Gemma 4 12B");
  assert.equal(c.engineProblem(), null);
  assert.ok(c.note.textContent.includes("the run starts it first"), c.note.textContent);
  assert.deepEqual(settings, { backend: "local", localModel: "omarchy:gemma-4-12b", onLimit: "claude", model: "gpt-5.1" }, "the cloud Model is kept apart");
  c.openDialog({ plan: "demo.plan.md" });
  assert.deepEqual(shownLabels(c), ["Engine", "Ticks"]);
  assert.ok(!byAct("run-start").disabled);
  invoked.length = 0;
  await c.start();
  const start = invoked.find(([cmd]) => cmd === "agent_start")?.[1];
  assert.equal(start.backend, "local");
  assert.equal(start.model, "omarchy:gemma-4-12b");
  assert.equal(start.onLimit, null, "no --on-limit for a local run");
  // Back to codex in the open dialog: the fields come back.
  change(c.backend, "codex");
  assert.deepEqual(shownLabels(c), ["Engine", "Ticks", "On limit", "Model"]);
  byAct("run-cancel").click();
  assert.equal(dialog(), null);
  // The queue lightbox with a local model: Engine only, and Start hands the id as the model.
  change(c.backend, "local:ollama:llama3.1:8b");
  const started = [];
  c.openQueueDialog({ kind: "queue", lines: ["q"], note: null, onStart: (o) => started.push(o) });
  assert.deepEqual(shownLabels(c), ["Engine"]);
  byAct("run-start").click();
  assert.deepEqual(started, [{ backend: "local", model: "ollama:llama3.1:8b", note: undefined }]);
});

test("a remembered local model survives the table read, and a removed one is shown gone and blocks Start", async () => {
  table = TABLE;
  settings = { backend: "local", localModel: "ollama:llama3.1:8b" };
  const c = new RunControls(() => {});
  // The folder's memory is read before the table arrives: the pick waits as "checking".
  await c.loadWorkspace();
  assert.equal(c.backend.value, "local:ollama:llama3.1:8b");
  await flush();
  assert.equal(c.backend.value, "local:ollama:llama3.1:8b", "kept once the table arrives");
  assert.equal(c.engineProblem(), null);
  // The model is removed while Colony runs: a refresh (window focus) keeps it, marked gone.
  table = TABLE.filter((r) => r.model !== "ollama:llama3.1:8b");
  c.refreshChoices();
  await flush();
  assert.equal(c.backend.value, "local:ollama:llama3.1:8b", "never swapped for another engine");
  const gone = options(c).find((o) => o.value === "local:ollama:llama3.1:8b");
  assert.deepEqual(gone, { value: "local:ollama:llama3.1:8b", text: "Local · ollama:llama3.1:8b (not found now)", disabled: true });
  assert.match(c.engineProblem(), /not in agent-kit models now/);
  c.openDialog({ plan: "demo.plan.md" });
  assert.ok(byAct("run-start").disabled, "Start is off on a model that is gone");
  assert.ok(c.note.classList.contains("warn"));
  // It comes back (set up again): Start follows the refresh while the dialog is open.
  table = TABLE;
  c.refreshChoices();
  await flush();
  assert.ok(!byAct("run-start").disabled);
  byAct("run-cancel").click();
});

test("a refresh with the same table keeps the option elements (an open dropdown is not replaced)", async () => {
  table = TABLE;
  settings = {};
  const c = new RunControls(() => {});
  await flush();
  const first = c.backend.children[5];
  c.refreshChoices();
  await flush();
  assert.equal(c.backend.children[5], first, "same table: same <option>");
  table = TABLE.filter((r) => r.model !== "ollama:llama3.1:8b");
  c.refreshChoices();
  await flush();
  assert.equal(c.backend.children.length, TABLE.length - 1, "a changed table rebuilds them");
});

test("a folder with no remembered engine starts on Claude, also after a folder on a local model", async () => {
  table = TABLE;
  settings = {};
  const c = new RunControls(() => {});
  await flush();
  await c.loadWorkspace();
  assert.equal(c.backend.value, "claude");
  settings = { backend: "local", localModel: "omarchy:qwen3.8-27b-gufo" };
  await c.loadWorkspace();
  assert.equal(c.backend.value, "local:omarchy:qwen3.8-27b-gufo", "a remembered local model stays");
  settings = {};
  await c.loadWorkspace();
  assert.equal(c.backend.value, "claude", "the next folder does not inherit it");
  c.refreshChoices();
  await flush();
  assert.equal(c.backend.value, "claude");
});

test("with no choice for the folder, the Omarchy default agent is picked; a newer pick wins", async () => {
  table = TABLE.map((r) => (r.id === "codex" ? { ...r, systemDefault: true } : r));
  settings = {};
  const c = new RunControls(() => {});
  await flush();
  await c.loadWorkspace();
  assert.equal(c.backend.value, "codex");
  assert.ok(c.note.textContent.includes("Omarchy default agent"), c.note.textContent);
  change(c.backend, "claude");
  c.refreshChoices();
  await flush();
  assert.equal(c.backend.value, "claude");
});

test("an older engine: the placeholder cannot be picked and the plain engines still work", async () => {
  table = [row("claude"), row("codex"), { id: "local", bin: "pi", available: false, note: NOTE, needsEngine: "driver protocol 1.6.0", reason: "needs an engine with driver protocol 1.6.0 or newer (current 1.4.0)" }];
  settings = { backend: "local" };
  const c = new RunControls(() => {});
  await flush();
  await c.loadWorkspace();
  assert.notEqual(splitEngine(c.backend.value).backend, "local", "a bare remembered local never lands on the placeholder");
  assert.deepEqual(options(c).at(-1), { value: "local", text: "Local models (needs a newer engine)", disabled: true });
});

test("model_loading (driver protocol 1.6.0) reads as one loading line per phase", () => {
  const ev = (phase, elapsedMs, detail) => ({ v: 1, type: "model_loading", tick: 1, backend: "local", model: "omarchy:qwen3.8-27b-gufo", phase, elapsedMs, ...(detail ? { detail } : {}) });
  assert.equal(modelLoadingText(modelLoading(ev("starting", 0))), "Starting omarchy:qwen3.8-27b-gufo…");
  assert.equal(modelLoadingText(modelLoading(ev("loading", 12400))), "Loading omarchy:qwen3.8-27b-gufo… 12 s");
  assert.equal(modelLoadingText(modelLoading(ev("ready", 45000))), "omarchy:qwen3.8-27b-gufo ready after 45 s");
  assert.equal(modelLoadingText(modelLoading(ev("failed", 30000, "unit failed"))), "omarchy:qwen3.8-27b-gufo failed to start after 30 s: unit failed (no other engine takes over)");
  for (const bad of [{ type: "model_loading" }, { ...ev("loading", 1), phase: "warming" }, { ...ev("loading", 1), model: 3 }, { type: "log" }]) {
    assert.equal(modelLoading(bad), null, JSON.stringify(bad));
  }
  assert.equal(modelLoading({ ...ev("loading", -5) }).elapsedMs, 0);
});

test("the run store and the transcript take model_loading: loading state until the agent speaks, one line updated in place", async () => {
  const runs = await readFile(new URL("../src/runs.ts", import.meta.url), "utf8");
  assert.ok(runs.includes('case "model_loading": {') && runs.includes("run.loading = l.phase === \"starting\" || l.phase === \"loading\" ? l : null;"));
  assert.ok(runs.includes('if (ev.type === "agent_event" || ev.type === "tick_end" || ev.type === "run_end") this.loaded(run);'));
  const tr = await readFile(new URL("../src/transcript.ts", import.meta.url), "utf8");
  assert.ok(tr.includes('case "model_loading":') && tr.includes("this.loadingLines.get(key)"), "transcript keeps one line per tick and model");
  assert.ok(tr.includes("r.loading ? `loading ${r.loading.model}…` : \"running\""), "the run chip says loading");
});

test("main.ts reads the engine through the picker's selection and re-reads the table on focus", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.ok(!/controls\.backend\.value(?!\s*=)/.test(main.replace(/pick\(controls\.backend[^)]*\)/g, "")), "no raw controls.backend.value outside the smoke picks");
  assert.ok(main.includes("engine: () => controls.selection().backend"));
  const focus = main.slice(main.indexOf('window.addEventListener("focus", () => {\n  void readiness.load(2000);'));
  assert.ok(focus.slice(0, 400).includes("controls.refreshChoices();"), "focus re-reads local models");
  const cockpit = await readFile(new URL("../src/cockpit.ts", import.meta.url), "utf8");
  assert.ok(cockpit.includes("this.controls.engineText()") && !cockpit.includes("this.controls.backend.value"));
});
