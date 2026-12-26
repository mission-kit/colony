// Groups card of the Chats view: messages between the agent sessions of the opened folder,
// through `agent-kit chat groups` (src-tauri/src/chatgroups.rs; kit ADR
// 2026-12-24_group-chat-semantics).
//
// Read on demand, never polled: when the tab opens, after an action and from Refresh. Colony
// has no general file watcher to hang the kit's store on, so Refresh is how a new message of
// another session gets in while the tab stays open.
//
// Everything a message carries is untrusted: it is rendered with text nodes, and its sender is
// a label anybody can write. Only `sentHere` (this app's own record) says "Sent from this app".
import { api, type ChatGroup, errText, type GroupCall, type GroupList, type GroupMember, type GroupMessage, type GroupRead, type GroupSent, h } from "./api";
import { chats } from "./chats";
import { ago, btn, card, chip, iconBtn } from "./ui";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_MENTIONS = 20;
const UNVERIFIED = "A label in a local file, not proof: any program of your user can write it";

/**
 * Who has read `m`, from the unread count of each member: a member has read it when it has no
 * more unread messages than came after it. `messages` is the group's newest messages, oldest
 * first, read before `members`, so a message that arrives in between can only show as unread.
 */
export function readers(m: GroupMessage, messages: GroupMessage[], members: GroupMember[], self: string | null): { read: number; of: number } {
  const later = messages.slice(messages.indexOf(m) + 1);
  const others = members.filter((x) => x.sessionId !== self && x.sessionId !== m.from.sessionId && x.joinedAt <= m.at);
  return { read: others.filter((x) => x.unread <= later.filter((l) => l.from.sessionId !== x.sessionId).length).length, of: others.length };
}

/** Nothing to show for a call: its folder is no longer open, or the engine has no group chat. */
class Stale extends Error {}

interface Draft {
  text: string;
  mentions: string[];
}

export class ChatGroups {
  readonly el: HTMLElement;
  /** Read since the folder opened. */
  loaded = false;
  /** The version of an engine without group chat: nothing is called again until Check again. */
  private unsupported = "";
  private self: string | null = null;
  private groups: ChatGroup[] = [];
  private selected = "";
  private read: GroupRead | null = null;
  /** The read the log scrolled to the end of. */
  private shown: GroupRead | null = null;
  private error = "";
  private notes: string[] = [];
  private drafts = new Map<string, Draft>();
  private mentions: string[] = [];
  /** Actions waiting or running, by name: a second click on one does nothing. */
  private pending = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  /** When the list and the open group were last read without an error. */
  private readAt: Date | null = null;

  // The fields keep their nodes across renders, so a draft and the focus stay.
  private refresh = iconBtn("refresh", "Refresh", () => void this.open(), { class: "link", "data-act": "groups-refresh", title: "Read the groups again" });
  // Not a live region: the time changes at every read and would be spoken each time.
  private readTime = h("span", { class: "run-meta mono", "data-act": "groups-read-at" });
  private status = h("div", { class: "cg-status dim small", role: "status" });
  private recheck = btn("Check again", () => this.checkAgain(), { class: "link" });
  private list = h("div", { class: "cg-list", role: "group", "aria-label": "Groups" });
  private name = h("input", { type: "text", maxlength: "40", placeholder: "new-group", "aria-label": "New group name", autocomplete: "off", spellcheck: "false" });
  private create = btn("Create", () => void this.createGroup(), { "data-act": "group-create" });
  private createRow = h("div", { class: "actions" }, this.name, this.create);
  private members = h("div", { class: "cg-members", role: "group", "aria-label": "Members" });
  private addPick = h("select", { "aria-label": "Session to add" });
  private add = btn("Add", () => void this.member("add", this.addPick.value), { "data-act": "group-add" });
  private log = h("div", { class: "cg-log", role: "region", tabindex: "0" });
  private text = h("textarea", { rows: "3", "aria-label": "Message", placeholder: "Message to the group" });
  private to = h("div", { class: "chips", role: "group", "aria-label": "Mentions" });
  private mentionPick = h("select", { "aria-label": "Session to mention" });
  private mention = btn("Mention", () => this.addMention(this.mentionPick.value), { "data-act": "group-mention" });
  private send = btn("Send", () => void this.sendMessage(), { class: "primary", "data-act": "group-send", title: "Ctrl+Enter" });
  private sendStatus = h("div", { class: "cg-status dim small", role: "status" });
  private group = h(
    "div",
    { class: "cg-group" },
    this.members,
    h("div", { class: "actions" }, this.addPick, this.add),
    this.log,
    this.text,
    this.to,
    h("div", { class: "actions" }, this.mentionPick, this.mention, this.send),
    this.sendStatus,
    h("p", { class: "hint" }, "A message is information for the sessions. It approves nothing, and a session sees it at its next read."),
  );

  constructor() {
    this.el = card({ title: "Groups", icon: "chats", aside: [this.readTime, this.refresh] }, h("div", { class: "actions" }, this.status, this.recheck), this.list, this.createRow, this.group);
    this.el.classList.add("chat-groups");
    this.name.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) void this.createGroup();
    });
    this.text.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing || !(ev.ctrlKey || ev.metaKey)) return;
      ev.preventDefault();
      void this.sendMessage();
    });
    // The titles the names come from.
    chats.on(() => this.render());
    this.render();
  }

  /** Another folder: drop everything of the previous one, its running answers included. */
  reset() {
    this.epoch++;
    this.pending.clear();
    this.loaded = false;
    this.self = null;
    this.groups = [];
    this.selected = "";
    this.read = null;
    this.error = "";
    this.readAt = null;
    this.notes = [];
    this.drafts.clear();
    this.setDraft();
    this.say("");
    this.render();
  }

  /** The tab opened, or Refresh. */
  open(): Promise<void> {
    if (this.unsupported) return Promise.resolve();
    this.loaded = true;
    return this.act("load", () => this.load());
  }

  /** The window got the focus back with this tab open: what another program sent shows now. */
  returned(): Promise<void> {
    if (!this.loaded || (this.readAt && Date.now() - this.readAt.getTime() < 2000)) return Promise.resolve();
    return this.open();
  }

  private checkAgain() {
    this.unsupported = "";
    void this.open();
  }

  /** Run `work` after the actions before it, once per `name` at a time. */
  private act(name: string, work: () => Promise<void>): Promise<void> {
    if (this.pending.has(name)) return Promise.resolve();
    this.pending.add(name);
    const epoch = this.epoch;
    this.render();
    const run = this.tail.then(async () => {
      if (epoch !== this.epoch) return;
      try {
        await work();
      } catch (e) {
        if (!(e instanceof Stale)) this.error = errText(e);
      }
      if (epoch !== this.epoch) return;
      this.pending.delete(name);
      this.render();
    });
    this.tail = run;
    return run;
  }

  private async call<T>(c: GroupCall): Promise<T> {
    const epoch = this.epoch;
    const r = await api.chatGroups<T>(c).catch((e) => {
      throw epoch === this.epoch ? e : new Stale();
    });
    if (epoch !== this.epoch) throw new Stale();
    if (r && typeof r === "object" && "unsupported" in r) {
      this.unsupported = r.unsupported;
      throw new Stale();
    }
    return r as T;
  }

  /** The open group's messages, then the list: the order `readers` needs. */
  private async load() {
    this.error = "";
    let failed = "";
    try {
      const group = this.selected;
      this.read = group ? await this.call<GroupRead>({ verb: "read", group }) : null;
    } catch (e) {
      if (e instanceof Stale) throw e;
      this.read = null;
      failed = errText(e);
    }
    const l = await this.call<GroupList>({ verb: "list" });
    this.self = l.self;
    this.groups = l.groups;
    this.notes = [...l.problems, ...(this.read?.problems ?? [])];
    if (this.selected && !l.groups.some((g) => g.group === this.selected)) this.choose("");
    this.error = failed;
    if (!failed) this.readAt = new Date();
  }

  /** Switch to `group` ("" for none), keeping the draft of the one before. */
  private choose(group: string) {
    if (this.selected) this.drafts.set(this.selected, { text: this.text.value, mentions: this.mentions });
    this.selected = group;
    this.read = null;
    this.say("");
    this.setDraft(this.drafts.get(group));
  }

  /** The line under the message field. */
  private say(text: string, error = false) {
    this.sendStatus.textContent = text;
    this.sendStatus.classList.toggle("cg-error", error);
  }

  private setDraft(d: Draft = { text: "", mentions: [] }) {
    this.text.value = d.text;
    this.mentions = d.mentions;
  }

  private select(group: string) {
    this.choose(this.selected === group ? "" : group);
    this.render();
    if (this.selected) void this.act(`open ${group}`, () => this.load());
  }

  private createGroup(): Promise<void> {
    const group = this.name.value.trim();
    if (!NAME.test(group)) {
      this.error = "A group name takes 1 to 40 lower-case letters, digits and -, and starts with a letter or digit.";
      this.render();
      return Promise.resolve();
    }
    return this.act("create", async () => {
      // A group whose join failed still exists: read the list whatever happened.
      const failed = await this.call({ verb: "create", group }).then(() => "", (e) => this.refused(e));
      if (!failed) {
        this.name.value = "";
        this.choose(group);
      }
      await this.load();
      this.error ||= failed;
    });
  }

  private member(verb: "add" | "remove", session: string): Promise<void> {
    const group = this.selected;
    if (!group || !session) return Promise.resolve();
    return this.act("members", async () => {
      const failed = await this.call({ verb, group, session }).then(() => "", (e) => this.refused(e));
      await this.load();
      this.error ||= failed;
    });
  }

  private refused(e: unknown): string {
    if (e instanceof Stale) throw e;
    return errText(e);
  }

  /** The picker puts the visible name in the text and the id in the message. The text itself is
   *  never searched for names. */
  private addMention(id: string) {
    if (!id || this.mentions.includes(id) || this.mentions.length >= MAX_MENTIONS) return;
    this.mentions = [...this.mentions, id];
    const t = this.text;
    const at = t.selectionStart ?? t.value.length;
    const before = t.value.slice(0, at);
    const word = `${before && !/\s$/.test(before) ? " " : ""}@${this.nameOf(id)} `;
    t.value = before + word + t.value.slice(t.selectionEnd ?? at);
    this.render();
    t.focus();
    t.setSelectionRange?.(at + word.length, at + word.length);
  }

  private sendMessage(): Promise<void> {
    const group = this.selected;
    const text = this.text.value;
    if (!group || !text.trim()) return Promise.resolve();
    const mentions = this.mentions;
    return this.act("send", async () => {
      this.say("Sending…");
      let sent: GroupSent;
      try {
        sent = await this.call<GroupSent>({ verb: "send", group, text, mentions, join: !this.current()?.members.some((m) => m.sessionId === this.self) });
      } catch (e) {
        // Refused: the draft stays as it is.
        const why = this.refused(e);
        if (this.selected === group) this.say(why, true);
        else this.error = `Not sent to ${group}: ${why}`;
        return;
      }
      const once = sent.deliveredOnce.length;
      const done = ["Sent.", ...(once ? [`${once} mentioned session${once === 1 ? "" : "s"} outside the group get${once === 1 ? "s" : ""} only this message.`] : []), ...(sent.remembered ? [] : ["This app could not record it, so it shows as unverified."])].join(" ");
      // Written on while it was sent, or another group is open now: that draft is not this one.
      if (this.selected === group) {
        if (this.text.value === text) this.setDraft();
        this.say(done);
      } else this.drafts.delete(group);
      await this.load();
    });
  }

  private current(): ChatGroup | undefined {
    return this.groups.find((g) => g.group === this.selected);
  }

  /** The title the Chats card knows for a session, else its id. */
  private nameOf(id: string): string {
    return chats.list?.sessions.find((s) => s.id === id)?.title || id;
  }

  // ---- render --------------------------------------------------------------------------
  private render() {
    const off = !!this.unsupported;
    const g = off ? undefined : this.current();
    const busy = this.pending.size > 0;
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.cgKey;
    this.refresh.hidden = off;
    this.readTime.hidden = off || !this.readAt;
    if (this.readAt) {
      const today = this.readAt.toDateString() === new Date().toDateString();
      this.readTime.textContent = `Read at ${today ? this.readAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : this.readAt.toLocaleString([], { dateStyle: "short", timeStyle: "short" })}`;
      this.readTime.title = "Newer messages show after the next read: Refresh, this tab opening, or the window getting the focus";
    }
    this.recheck.hidden = !off;
    this.list.hidden = this.createRow.hidden = off;
    this.group.hidden = !g;
    this.el.setAttribute("aria-busy", String(busy));
    this.setStatus(busy);
    // Not `disabled`: that would drop the keyboard focus. `act` ignores the second click.
    for (const [b, name] of [[this.create, "create"], [this.add, "members"], [this.send, "send"]] as const) b.setAttribute("aria-disabled", String(this.pending.has(name)));
    this.list.replaceChildren(...this.groups.map((x) => this.groupRow(x)));
    if (g) {
      this.log.setAttribute("aria-label", `Messages in ${g.group}`);
      this.renderMembers(g);
      this.renderMentions(g);
      this.renderLog(g);
    }
    // A rebuilt button gets its focus back; one that is gone hands it to the field beside it.
    if (focused) ([...this.el.querySelectorAll<HTMLElement>("[data-cg-key]")].find((e) => e.dataset.cgKey === focused) ?? (focused.startsWith("t:") ? this.text : this.addPick)).focus({ preventScroll: true });
  }

  private setStatus(busy: boolean) {
    const text = this.unsupported
      ? `The installed Agent Kit (${this.unsupported}) has no group chat. Update it in Settings → Engine…`
      : this.error || (busy ? "Reading…" : this.notes.length ? this.notes.join(" ") : this.read ? `${this.read.messages.length} message${this.read.messages.length === 1 ? "" : "s"} shown in ${this.selected}.` : this.groups.length ? "" : this.loaded ? "No groups in this folder yet. Create one, then add sessions." : "");
    // Written only when it changes, so a screen reader says it once.
    if (this.status.textContent !== text) this.status.textContent = text;
    this.status.classList.toggle("cg-error", !!this.error && !this.unsupported);
  }

  private keyed<T extends HTMLElement>(el: T, key: string): T {
    el.dataset.cgKey = key;
    return el;
  }

  private groupRow(g: ChatGroup): HTMLElement {
    const mine = g.members.find((m) => m.sessionId === this.self)?.unread ?? 0;
    const on = g.group === this.selected;
    const b = btn("", () => this.select(g.group), { class: `cg-row${on ? " active" : ""}`, "aria-expanded": String(on) });
    const others = g.members.filter((m) => m.sessionId !== this.self);
    b.append(
      h("strong", { class: "grow ellipsis" }, g.group),
      ...(mine ? [chip(`${mine} unread`, "chip-gate")] : []),
      h("span", { class: "run-meta mono" }, `${others.length} session${others.length === 1 ? "" : "s"}`, h("span", {}, `${g.messages} message${g.messages === 1 ? "" : "s"}`), ...(g.lastMessageAt ? [h("span", {}, ago(g.lastMessageAt))] : [])),
    );
    return this.keyed(b, `g:${g.group}`);
  }

  private renderMembers(g: ChatGroup) {
    const others = g.members.filter((m) => m.sessionId !== this.self);
    this.members.replaceChildren(
      ...others.map((m) => {
        const name = this.nameOf(m.sessionId);
        const el = chip("", "cg-member");
        el.title = m.sessionId;
        const x = btn("✕", () => void this.member("remove", m.sessionId), { class: "link", "aria-label": `Remove ${name} from ${g.group}`, title: "Remove from the group" });
        el.append(h("span", { class: "ellipsis" }, name), h("span", { class: "dim" }, m.unread ? `${m.unread} unread` : "all read"), this.keyed(x, `m:${m.sessionId}`));
        return el;
      }),
      ...(others.length ? [] : [h("span", { class: "dim small" }, "No sessions in this group yet.")]),
    );
    const free = (chats.list?.sessions ?? []).filter((s) => !g.members.some((m) => m.sessionId === s.id));
    this.fill(this.addPick, free.length ? "Add a session…" : "No other saved session", free.map((s) => [s.id, this.option(s.id)]));
  }

  private renderMentions(g: ChatGroup) {
    const inside = g.members.map((m) => m.sessionId).filter((id) => id !== this.self);
    const outside = (chats.list?.sessions ?? []).map((s) => s.id).filter((id) => !g.members.some((m) => m.sessionId === id));
    this.fill(this.mentionPick, "Mention a session…", [...inside.map((id): [string, string] => [id, this.option(id)]), ...outside.map((id): [string, string] => [id, `${this.option(id)} (not in the group: gets only this message)`])].filter(([id]) => !this.mentions.includes(id)));
    this.to.replaceChildren(
      ...this.mentions.map((id) => {
        const el = chip("", "cg-member");
        el.title = id;
        const x = btn("✕", () => {
          this.mentions = this.mentions.filter((m) => m !== id);
          this.render();
        }, { class: "link", "aria-label": `Do not mention ${this.nameOf(id)}` });
        el.append(h("span", { class: "ellipsis" }, `To ${this.nameOf(id)}`), this.keyed(x, `t:${id}`));
        return el;
      }),
    );
    this.to.hidden = !this.mentions.length;
  }

  private option(id: string): string {
    const name = this.nameOf(id);
    return name === id ? id : `${name} · ${id.slice(0, 8)}`;
  }

  /** Fill a picker only when its options change, so an open one stays open. */
  private fill(el: HTMLSelectElement, hint: string, options: [string, string][]) {
    const key = JSON.stringify([hint, options]);
    if (el.dataset.options === key) return;
    el.dataset.options = key;
    el.replaceChildren(h("option", { value: "" }, hint), ...options.map(([value, label]) => h("option", { value }, label)));
    el.value = "";
  }

  private renderLog(g: ChatGroup) {
    const r = this.read;
    const top = this.log.scrollTop;
    if (!r) {
      this.log.replaceChildren(h("div", { class: "empty dim" }, this.pending.size ? "Reading…" : "Messages not read."));
      return;
    }
    const note = (text: string) => h("div", { class: "dim small" }, text);
    this.log.replaceChildren(
      ...(r.member ? [] : [note("This app is not in the group. It joins when you send the first message, and shows the messages sent after that.")]),
      ...(r.unread ? [note(`${r.unread} more unread: Refresh shows the next ones.`)] : []),
      ...(r.invalidLines ? [note(`${r.invalidLines} line${r.invalidLines === 1 ? "" : "s"} of the group file skipped: not valid messages.`)] : []),
      ...(r.member && !r.messages.length ? [note("No messages since this app joined.")] : []),
      ...r.messages.map((m) => this.message(m, r.messages, g)),
    );
    // The newest message is at the bottom; a render with nothing new keeps the place.
    this.log.scrollTop = r === this.shown ? top : this.log.scrollHeight;
    this.shown = r;
  }

  private message(m: GroupMessage, all: GroupMessage[], g: ChatGroup): HTMLElement {
    const id = m.from.sessionId;
    const who = m.sentHere
      ? [h("strong", {}, "Sent from this app")]
      : [h("strong", { class: "ellipsis", title: id ?? "" }, id ? this.nameOf(id) : "No session id"), h("span", { class: "chip", title: UNVERIFIED }, "unverified")];
    const seen = m.sentHere ? readers(m, all, g.members, this.self) : null;
    const foot = [
      ...(m.mentions.length ? [`To ${m.mentions.map((x) => (x === this.self ? "this app" : this.nameOf(x))).join(", ")}`] : []),
      ...(m.delivery === "once" ? ["Shown once: this app is not in the group"] : []),
      ...(seen ? [seen.of ? `Sent · read by ${seen.read} of ${seen.of}` : "Sent · no other session in the group yet"] : []),
    ];
    const el = h(
      "article",
      { class: "cg-msg" },
      h("div", { class: "cg-msg-head" }, ...who, h("span", { class: "dim small", title: m.at }, ago(m.at))),
      m.text === null ? h("div", { class: "cg-text dim" }, `Text withheld: it has a line that starts with ${m.withheld ?? "a gate marker"}, which a group message may not carry.`) : h("div", { class: "cg-text" }, m.text),
      ...foot.map((t) => h("div", { class: "dim small" }, t)),
    );
    el.dataset.sentHere = String(m.sentHere);
    return el;
  }
}
