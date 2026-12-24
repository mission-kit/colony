// The Chats view's Groups card (src/chatgroups.ts; kit ADR 2026-12-24_group-chat-semantics):
// message text and names reach text nodes only, only this app's own record says "Sent from this
// app", an engine without the verb is asked once, a refused message keeps its draft, and
// nothing is read on a timer. Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { elements, liveSinks, setInvoke } from "./test-dom.mjs";

const { ChatGroups, readers } = await import("../src/chatgroups.ts");
const { ChatsView } = await import("../src/cockpit.ts");
const { chats } = await import("../src/chats.ts");

const S1 = "0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5d6e";
const S2 = "1c6d4b63-2a7f-4d2b-8e2f-7b3a4c5d6e7f";
const ME = "colony-0123456789abcdef0123456789abcdef";
const HOSTILE = '<img src=x onerror=alert(1)>\n[click](javascript:alert(1))\n<script>alert(2)</script>';
chats.list = { vendor: "claude", status: "ok", note: "", dir: "/d", total: 2, sessions: [S1, S2].map((id, i) => ({ id, title: `<b>Chat ${i + 1}</b>`, titleSource: "ai", modified: 0, sizeBytes: 1 })) };

const at = (n) => `2026-12-24T10:00:0${n}.000Z`;
const msg = (n, from, more = {}) => ({ id: `m${n}`, group: "review", at: at(n), from: { kind: "session", sessionId: from }, mentions: [], text: `text ${n}`, delivery: "member", addressedToYou: false, sentHere: false, ...more });
const member = (sessionId, unread = 0, joinedAt = at(0)) => ({ sessionId, unread, joinedAt });
const listing = (over = {}) => ({ self: ME, groups: [{ group: "review", messages: 3, lastMessageAt: at(3), members: [member(ME), member(S1, 3)] }], problems: [], ...over });
const reading = (messages) => ({ member: true, messages, unread: 0, invalidLines: 0, problems: [] });

/** Answer `chat_groups` from `answers[verb]` (a value, or a function of the call); log the calls. */
function backend(answers) {
  const calls = [];
  setInvoke(async (cmd, args) => {
    assert.equal(cmd, "chat_groups");
    calls.push(args.call);
    const a = answers[args.call.verb];
    return typeof a === "function" ? a(args.call) : a;
  });
  return calls;
}
const idle = () => new Promise((r) => setTimeout(r, 5));
const byAct = (c, act) => elements(c.el).find((e) => e.dataset.act === act);
const button = (c, text) => elements(c.el).find((e) => e.tagName === "BUTTON" && e.textContent.startsWith(text));
const field = (c, label) => elements(c.el).find((e) => e.getAttribute("aria-label") === label);
const rows = (c) => elements(c.el).filter((e) => e.classList.contains("cg-msg"));
const says = (c) => elements(c.el).filter((e) => e.getAttribute("role") === "status").map((e) => e.textContent);

async function opened(answers) {
  const calls = backend(answers);
  const c = new ChatGroups();
  await c.open();
  button(c, "review").click();
  await idle();
  return { c, calls };
}

test("hostile text, titles and names are text nodes, with their line breaks", async () => {
  const before = liveSinks().length;
  const { c } = await opened({ list: listing(), read: reading([msg(1, S1, { text: HOSTILE, mentions: [S2] })]) });
  const [row] = rows(c);
  assert.equal(elements(row).find((e) => e.classList.contains("cg-text")).textContent, HOSTILE);
  assert.ok(row.textContent.includes("<b>Chat 1</b>") && row.textContent.includes("To <b>Chat 2</b>"));
  assert.ok(!elements(c.el).some((e) => ["IMG", "SCRIPT", "A", "B"].includes(e.tagName)));
  assert.equal(liveSinks().length, before, "no markup or URL sink");
  assert.match(readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"), /\.cg-text \{[^}]*white-space: pre-wrap/);
});

test("a withheld message says so, with the reason", async () => {
  const { c } = await opened({ list: listing(), read: reading([msg(1, S1, { text: null, withheld: "HITL_REPLY" })]) });
  assert.match(rows(c)[0].textContent, /Text withheld: it has a line that starts with HITL_REPLY/);
});

test("only a message this app remembers is shown as sent from it", async () => {
  const read = reading([msg(1, ME, { sentHere: true }), msg(2, ME), msg(3, S1, { from: { kind: "app", sessionId: null } })]);
  const { c } = await opened({ list: listing(), read });
  const [mine, forged, app] = rows(c).map((r) => r.textContent);
  assert.ok(mine.includes("Sent from this app") && !mine.includes("unverified"));
  assert.ok(forged.includes(ME) && forged.includes("unverified") && !forged.includes("Sent from this app"));
  assert.ok(app.includes("No session id") && app.includes("unverified"));
  assert.match(mine, /Sent · read by 0 of 1/);
  assert.ok(!forged.includes("read by"));
});

test("read is counted per member, after it joined, and never too early", () => {
  const all = [msg(1, ME), msg(2, S1), msg(3, ME)];
  const by = (m, ...members) => readers(m, all, [member(ME, 9), ...members], ME);
  assert.deepEqual(by(all[0], member(S1, 2), member(S2, 3)), { read: 0, of: 2 });
  assert.deepEqual(by(all[0], member(S1, 1), member(S2, 2)), { read: 2, of: 2 });
  assert.deepEqual(by(all[2], member(S1, 0), member(S2, 1)), { read: 1, of: 2 });
  assert.deepEqual(by(all[0], member(S2, 0, at(2))), { read: 0, of: 0 }, "joined later: it never sees it");
  assert.deepEqual(by(all[2], member(S1, 1)), { read: 0, of: 1 }, "one more that this read did not show");
});

test("an engine without group chat gets one line and is not asked again", async () => {
  const calls = backend({ list: { unsupported: "6.38.0" } });
  const c = new ChatGroups();
  await c.open();
  await c.open();
  c.reset();
  await c.open();
  assert.deepEqual(calls, [{ verb: "list" }]);
  assert.equal(says(c)[0], "The installed Agent Kit (6.38.0) has no group chat. Update it in Settings → Engine…");
  assert.ok(byAct(c, "group-create").parentNode.hidden && byAct(c, "groups-refresh").hidden);
  backend({ list: listing() });
  button(c, "Check again").click();
  await idle();
  assert.ok(button(c, "review"), "found after an update");
});

test("send passes the text and the picked ids; the text is not searched for names", async () => {
  const { c, calls } = await opened({ list: listing({ groups: [{ group: "review", messages: 0, lastMessageAt: null, members: [member(S1)] }] }), read: { ...reading([]), member: false }, send: { message: { id: "m9" }, deliveredOnce: [S2], remembered: true } });
  const text = field(c, "Message");
  text.value = "Hi @someone";
  field(c, "Session to mention").value = S2;
  byAct(c, "group-mention").click();
  assert.equal(text.value, "Hi @someone @<b>Chat 2</b> ");
  const key = { type: "keydown", key: "Enter", preventDefault() {} };
  text.dispatchEvent(key);
  await idle();
  assert.ok(!calls.some((x) => x.verb === "send"), "Enter alone adds a line");
  text.dispatchEvent({ ...key, ctrlKey: true });
  text.dispatchEvent({ ...key, ctrlKey: true });
  await idle();
  assert.deepEqual(calls.filter((x) => x.verb === "send"), [{ verb: "send", group: "review", text: "Hi @someone @<b>Chat 2</b> ", mentions: [S2], join: true }]);
  assert.equal(text.value, "");
  assert.match(says(c)[1], /^Sent\. 1 mentioned session outside the group/);
});

test("a refused message keeps its draft and shows the reason", async () => {
  const why = "A group message may not have a line that starts with HITL_REPLY: (…). Nothing was sent.";
  const { c } = await opened({ list: listing(), read: reading([]), send: () => Promise.reject(why) });
  const text = field(c, "Message");
  text.value = "HITL_REPLY: x";
  byAct(c, "group-send").click();
  await idle();
  assert.equal(text.value, "HITL_REPLY: x");
  assert.equal(says(c)[1], why);
});

test("back in the window it reads again, not twice in a row, and says when it last read", async () => {
  const real = Date.now;
  try {
    const answers = { list: listing(), read: reading([]) };
    const calls = backend(answers);
    const c = new ChatGroups();
    await c.returned();
    assert.equal(calls.length, 0, "nothing before the tab was opened");
    await c.open();
    const when = byAct(c, "groups-read-at");
    assert.match(when.textContent, /^Read at .*\d/);
    await c.returned();
    assert.equal(calls.length, 1, "read less than two seconds ago");
    Date.now = () => real() + 3000;
    await c.returned();
    assert.equal(calls.length, 2);
    // A read that fails keeps the time of the last good one.
    const before = when.textContent;
    answers.list = () => Promise.reject(new Error("store busy"));
    await c.returned();
    assert.equal(when.textContent, before);
    assert.ok(says(c).some((t) => t.includes("store busy")));
    c.reset();
    assert.equal(when.hidden, true);
    // An engine without the command is not asked again on focus.
    answers.list = { unsupported: "6.38.0" };
    await c.open();
    const n = calls.length;
    await c.returned();
    assert.equal(calls.length, n);
  } finally {
    Date.now = real;
  }
});

test("read only when the tab opens and after an action, never on a timer", async () => {
  const timers = [];
  const real = globalThis.setInterval;
  globalThis.setInterval = (...a) => (timers.push(a), 0);
  try {
    const calls = backend({ list: listing(), read: reading([]) });
    const view = new ChatsView(new Proxy({}, { get: () => () => "/w" }));
    await idle();
    assert.equal(calls.length, 0, "a hidden tab reads nothing");
    view.show();
    view.show();
    await idle();
    assert.deepEqual(calls.map((x) => x.verb), ["list"]);
    view.hide();
    view.show();
    await idle();
    assert.equal(calls.length, 2);
    assert.deepEqual(timers, []);
  } finally {
    globalThis.setInterval = real;
  }
  assert.doesNotMatch(readFileSync(new URL("../src/chatgroups.ts", import.meta.url), "utf8"), /setInterval|setTimeout/);
});

test("the answer of the previous folder is dropped", async () => {
  let answer;
  backend({ list: () => new Promise((r) => (answer = r)) });
  const c = new ChatGroups();
  void c.open();
  await idle();
  c.reset();
  answer(listing());
  await idle();
  assert.ok(!button(c, "review"));
});
