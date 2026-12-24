// The event log of a driver run (src-tauri/src/runlog.rs writes it): the page says which control
// started the run, shows a log write error as one line without ending the run, and the run view
// opens the file by run id through the editor.
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { elements, setInvoke } from "./test-dom.mjs";

globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const started = [];
setInvoke(async (cmd, args) => {
  if (cmd === "agent_start") {
    started.push(args);
    return { id: started.length, cmd: "agent-kit run-plan", root: args.cwd ?? "/r", backend: args.backend, command: args.command ?? "run-plan" };
  }
  if (cmd === "agent_backends") return [];
  if (cmd === "context_sources") return { sources: [], family: "claude", cwd: "/r" };
  return {};
});
const { RunControls } = await import("../src/agent.ts");
const { runs } = await import("../src/runs.ts");
const { AgentTab } = await import("../src/transcript.ts");

test("agent_start names the control that started the run", async () => {
  const c = new RunControls(() => {});
  await c.start();
  await c.start("/other");
  await runs.start({ backend: "claude", maxTicks: 1 });
  assert.deepEqual(started.map((a) => a.origin), ["run-plan", "run-elsewhere", null]);
  // The two queue dialogs live in main.ts, which needs the whole window.
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const queueStarts = [...main.matchAll(/runs\.start\(\{[^}]*note: o\.note[^}]*\}\)/g)].map((m) => m[0].match(/origin: "([a-z-]+)"/)?.[1]);
  assert.deepEqual(queueStarts, ["queue-relaunch", "run-queue"]);
});

test("a log write error is one error line and the run goes on", async () => {
  const run = await runs.start({ backend: "claude", maxTicks: 1 });
  started.at(-1).onEvent.onmessage({ kind: "logError", message: "/d/runs/x.ndjson: No space left on device" });
  started.at(-1).onEvent.onmessage({ kind: "event", line: '{"type":"log","level":"info","message":"still here"}' });
  const errors = run.items.filter((i) => i.kind === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /run goes on.*No space left/);
  assert.equal(run.running, true);
  assert.equal(run.rows.at(-1).text, "still here");
});

test("the run view opens the event log by run id, from a labelled icon button", async () => {
  const run = await runs.start({ backend: "claude", maxTicks: 1 });
  const opened = [];
  const tab = new AgentTab(run, { openRepoFile() {}, showReview() {}, status() {}, openInEditor() {}, openRunLog: (id) => opened.push(id) });
  const b = elements(tab.el).find((e) => e.attributes["aria-label"] === "Open the event log file of this run");
  assert.ok(b && b.className.includes("has-icon"));
  b.click();
  assert.deepEqual(opened, [run.id]);
  tab.dispose();
});
