// Typed wrappers over the Colony Rust commands (src-tauri/src/*.rs).
import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConflictsListing, ProposeResult } from "./conflictmerge";
import type { ShellStatus } from "./shellstatus";

export interface StartupInfo {
  version: string;
  initialWorkspace: string | null;
  /** `colony --inbox`, `colony --open-folder` or the `colony://play` link on a first launch. */
  initialView: string | null;
  /** `--new-instance` (File → New window): with no folder, open on the welcome screen. */
  newInstance: boolean;
  webkitDmabuf: string;
  pathAdded: string[];
  agentKit: string | null;
  node: string | null;
  git: string | null;
  smoke: string | null;
  smokeShots: boolean;
  /** The title bar this window opened with (settings.json `ui.titleBar`, read at startup). */
  titleBar: "native" | "custom";
  /** A tiling window manager (Hyprland, sway, niri, i3), or null. */
  tilingWm: string | null;
}
/** File → New window (newwindow.rs): what was started; `spawned` is false on a smoke run. */
export interface NewWindowLaunch { argv: string[]; engine: string | null; spawned: boolean }
/** One menu of the native menu bar, read back from the window (menu.rs menu_state). */
export interface MenuState { label: string; items: { id: string; label: string; enabled: boolean }[] }
/** settings.json `ui.layout` (settings.rs LayoutSettings): unset fields keep the defaults. */
export interface LayoutSettings {
  terminalDock?: "bottom" | "top" | "side";
  terminalVisible?: boolean;
  explorerVisible?: boolean;
  explorerWidth?: number;
  terminalHeight?: number;
  terminalWidth?: number;
  railPosition?: "left" | "right";
  /** false: icon-only rail (tooltips and aria-labels kept). */
  railLabels?: boolean;
  /** false: the game item (Oligarchy) off the rail; unset or true shows it (src/railgame.ts). */
  railGame?: boolean;
  /** Where new terminal tabs of each kind open (unset kind: its default). Saved on its own
   *  patch when the operator moves a tab, never by the panel-change save. */
  terminalPlacement?: { shell?: "editor" | "panel"; interactive?: "editor" | "panel"; queue?: "editor" | "panel" };
  /** The centre split tree per folder (panes.ts SavedPanes, plus the write time `at`). Saved on
   *  its own patch whenever the tree or a strip changes; `{ "<folder>": null }` resets one. */
  panes?: Record<string, unknown>;
}
export interface WorkspaceInfo { root: string; name: string; isGit: boolean; hasKit: boolean; hasHandoff: boolean }
export interface Entry { name: string; path: string; isDir: boolean }
export interface DashboardInfo { url: string; port: number; servePath: string; logPath: string; engine: string }
export interface EngineManifest { name: string; version: string; node: string; driverProtocol: string; dashboardDataVersion: string | null; entry: string; dashboardServe: string }
export interface AppUpdateStatus {
  version: string;
  channel: "direct" | "package";
  install: string;
  canCheck: boolean;
  canInstall: boolean;
  note: string;
}
export interface AppUpdateInfo { current: string; available: string | null; notes: string | null; date: string | null }
export interface EngineStatus {
  source: "env" | "managed" | "unmanaged" | "none";
  label: string;
  root: string | null;
  manifest: EngineManifest | null;
  error: string | null;
  note: string | null;
  node: string | null;
  nodeVersion: string | null;
  nodeSource: string | null;
  nodeError: string | null;
  nodePin: string;
  installed: { version: string; current: boolean; supported: boolean; reason: string | null }[];
  previous: string | null;
  dataDir: string | null;
  supported: string;
  releaseRepo: string;
  dashboard: string | null;
  agentKitOverride: string | null;
  dashboardOverride: string | null;
}
export interface EngineInstallReport { version: string; path: string; sha256: string; signature: string; previous: string | null }
export type PtyEvent = { kind: "data"; data: string } | { kind: "exit"; code: number | null };
export type AgentEvent =
  | { kind: "event"; line: string }
  | { kind: "stderr"; line: string }
  | { kind: "exit"; code: number | null }
  | { kind: "review"; review: TickReview };
export interface FileChange { status: string; path: string; oldPath?: string }
export interface TickReview {
  runId: number;
  tick: number;
  backend: string;
  toplevel: string;
  headBefore: string | null;
  headAfter: string | null;
  files: FileChange[];
  resultLine: string | null;
  finished: boolean;
  at: string;
}
export interface FileVersions { before: string | null; after: string | null; note: string | null }
export interface EditorLaunch { mode: "terminal" | "detached"; argv: string[]; source: string; label: string }
/** Open in terminal file manager (filemanager.rs): `argv` empty means none on PATH, `hint` says what to install. */
export interface FileManagerLaunch { argv: string[]; label: string; source: "settings" | "PATH" | ""; hint: string }
/** Per folder. `chatModel`: the driver chat agent's model ("" or unset = small tier);
 *  `offerRelaunch`: offer a relaunch when a deferred gate moves in HANDOFF (default on);
 *  `tokenBudget`: per-run token budget the run views compare usage with (unset = none).
 *  `preanswer`: ask ids the driver chat answers from the setting (kit ADR 2026-10-26 Amend
 *  2026-10-28; only `context-checkpoint`; unset = none). */
export interface WorkspaceSettings { backend?: string; onLimit?: string; maxTicks?: number; model?: string; /** The local model of `backend: "local"` (kit id); `model` stays the other engines' model. */ localModel?: string; chatModel?: string; offerRelaunch?: boolean; tokenBudget?: number; preanswer?: string[] }
/** A command setting (settings.json `editor.command`, `fileManager`): a string split on whitespace, or an argv array. */
export type CommandSetting = string | string[];
export interface SettingsInfo { path: string; settings: { editor: { command?: CommandSetting; terminal?: boolean }; fileManager?: CommandSetting; workspaces: Record<string, WorkspaceSettings> } | null; error: string | null }
/** One field of the Kit config form (kitconfig.rs FIELDS); `path` is dotted (`stack.testCommands`). */
export interface KitConfigField { path: string; label: string; kind: "choice" | "text" | "lines"; options: string[] }
/** The open folder's `.cursor/agent-kit.config.json` (kitconfig.rs): `text` as on disk, none when missing; `canCreate`: the folder has `.cursor/`. */
export interface KitConfigInfo { path: string; exists: boolean; canCreate: boolean; text: string | null; fields: KitConfigField[] }
/** One field of the kit settings form (contextconfig.rs FIELDS, the Mission Control allowlist); `clearable`: null removes the key. */
export interface ContextConfigField { path: string; label: string; group: string; kind: "bool" | "int" | "choice" | "model"; options: string[]; min: number; max: number; clearable: boolean }
/** The open folder's `.cursor/context/config.json` (contextconfig.rs): `text` as on disk, none when missing; `canCreate`: the folder has `.cursor/`. */
export interface ContextConfigInfo { path: string; exists: boolean; canCreate: boolean; text: string | null; fields: ContextConfigField[] }
/** `systemDefault`: the desktop's default coding agent (Omarchy `omarchy-default-agent`) is this backend. */
/** One engine picker row (agent.rs `agent_backends`). `local` rows (driver protocol 1.6.0) carry
 *  the model of `agent-kit models --json`: `model` is the kit id (`<source>:<id>`, the run's
 *  `--model`), `state` is `running`, `stopped` or `not-fit`, `reason` why it cannot run. One
 *  `local` row without `model` is the placeholder: engine too old (`needsEngine`) or no listing. */
export interface BackendChoice { id: string; bin: string; available: boolean; note: string; needsEngine: string | null; systemDefault?: boolean; model?: string; label?: string; source?: string; state?: string; reason?: string }
/** The kit command a driver run runs: the tick loop or the queue runner (driver protocol 1.2.0). */
export type RunCommand = "run-plan" | "run-plan-all";
export interface AgentStarted { id: number; cmd: string; root: string; backend: string; command: RunCommand }
/** How "Run queue" starts run-plan-all with the current engine (agent.rs `queue_mode`). */
export interface QueueMode { driver: boolean; protocol: string | null; note: string }
/** `agent-kit queue gates` in the folder (agent.rs `queue_gates`): `decision` is the
 *  `--json` output, `prompt` the `--prompt` output; `supported` false on an engine without it. */
export interface QueueGates { supported: boolean; decision: unknown; prompt: string; note: string }
export interface ContextSource { label: string; kind: string; path: string; exists: boolean; bytes: number | null; lines: number | null; files: number | null; note: string }
export interface ContextReport { cwd: string; engine: string; family: string; slug: string | null; sources: ContextSource[] }
export type McEvent = { kind: "snapshot"; data: string } | { kind: "status"; connected: boolean; detail: string };
/** One row of the kit's commands catalog; `run` is Colony's Rust-side allowlist verdict. */
/** One catalog row (catalog.rs `CommandRow`). `context`, `interactiveOnly`, `audience` and
 *  `hidden` come from catalog 1.1.0; Rust fills today's defaults for an older catalog. */
export interface CommandRow { name: string; description: string; layer: string; headless: boolean; run: boolean; context?: string; interactiveOnly?: boolean; audience?: string; hidden?: boolean }
export interface CommandsCatalog { catalogVersion: string; kitVersion: string; commands: CommandRow[]; dropped: number; factory?: boolean }
export interface TermLaunch { argv: string[]; label: string; bin: string; note: string }
export interface ChatSession { id: string; title: string; titleSource: "custom" | "ai" | "first-prompt" | "none"; modified: number; sizeBytes: number }
export interface ChatList { vendor: string; status: "ok" | "unsupported"; note: string; dir: string | null; total: number; sessions: ChatSession[] }
/** Group chat (src-tauri/src/chatgroups.rs): one action, as data. */
export type GroupCall =
  | { verb: "list" }
  | { verb: "create" | "read"; group: string }
  | { verb: "add" | "remove"; group: string; session: string }
  | { verb: "send"; group: string; text: string; mentions: string[]; join: boolean };
export interface GroupMember { sessionId: string; joinedAt: string; unread: number }
export interface ChatGroup { group: string; messages: number; lastMessageAt: string | null; members: GroupMember[] }
/** A message as the kit stored it. `from` is a label anyone can write; `sentHere` is this app's own record. */
export interface GroupMessage { id: string; group: string; at: string; from: { kind: string; sessionId: string | null }; mentions: string[]; text: string | null; withheld?: string; delivery: "member" | "once"; addressedToYou: boolean; sentHere: boolean }
export interface GroupList { self: string | null; groups: ChatGroup[]; problems: string[] }
export interface GroupRead { member: boolean; messages: GroupMessage[]; unread: number; invalidLines: number; problems: string[] }
export interface GroupSent { message: { id: string }; deliveredOnce: string[]; remembered: boolean }
export interface GitFile { xy: string; path: string }
export interface GitStatus { isRepo: boolean; branch: string; header: string; prodBranch: boolean; files: GitFile[] }
/** The Explorer's git marks (`git_marks`): absolute paths; a path ending in `/` is a collapsed folder. */
export interface GitMarks { isRepo: boolean; marks: { path: string; mark: "M" | "A" | "U" | "D" | "R" | "!" | "I" }[] }
/** One decoration on a graph commit (`git_graph`): local branch, remote-tracking branch, tag or other ref. */
export interface GraphRef { name: string; kind: "branch" | "remote" | "tag" | "other"; head: boolean }
export interface GraphCommit { hash: string; parents: string[]; refs: GraphRef[]; author: string; date: string; subject: string }
/** One page of the read-only commit graph, newest first (children before parents). */
export interface GraphPage { isRepo: boolean; head: string | null; branch: string | null; upstream: string | null; commits: GraphCommit[]; more: boolean }
export interface CommitFile { status: string; path: string; oldPath: string | null }
export interface CommitDetail { hash: string; parents: string[]; author: string; email: string; date: string; message: string; files: CommitFile[] }

export const api = {
  appInfo: () => invoke<StartupInfo>("app_info"),
  appUpdateStatus: () => invoke<AppUpdateStatus>("app_update_status"),
  appUpdateCheck: () => invoke<AppUpdateInfo>("app_update_check"),
  appUpdateInstall: () => invoke<string>("app_update_install"),
  smokeLog: (line: string) => invoke<void>("smoke_log", { line }),
  smokeExit: () => invoke<void>("smoke_exit"),
  /** The smoke's stand-in for a file drop from the desktop (CSS pixels on Linux). */
  smokeDragDrop: (paths: string[], x: number, y: number) => invoke<void>("smoke_drag_drop", { paths, x, y }),
  menuState: () => invoke<MenuState[]>("menu_state"),
  smokeMenuClick: (id: string) => invoke<void>("smoke_menu_click", { id }),
  menuPopup: (index: number, x: number, y: number) => invoke<void>("menu_popup", { index, x, y }),
  openWorkspace: (path: string) => invoke<WorkspaceInfo>("open_workspace", { path }),
  listDir: (path: string) => invoke<Entry[]>("list_dir", { path }),
  listFiles: () => invoke<string[]>("list_files"),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  writeTextFile: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  createTextFile: (path: string, contents: string) => invoke<string>("create_text_file", { path, contents }),
  /** Explorer file operations, jailed to the workspace (workspace.rs); Delete goes to the trash. */
  createDir: (path: string) => invoke<string>("create_dir", { path }),
  renamePath: (from: string, to: string) => invoke<string>("rename_path", { from, to }),
  trashPath: (path: string) => invoke<void>("trash_path", { path }),
  /** Copy files dropped on the window into a workspace folder (dragdrop.rs). */
  dropCopy: (paths: string[], dir: string) => invoke<string[]>("drop_copy", { paths, dir }),
  dashboardStart: () => invoke<DashboardInfo>("dashboard_start"),
  engineStatus: () => invoke<EngineStatus>("engine_status"),
  engineInstall: (version?: string) => invoke<EngineInstallReport>("engine_install", { version: version || null }),
  engineRollback: () => invoke<string>("engine_rollback"),
  engineInstallNode: () => invoke<string>("engine_install_node"),
  mcSnapshot: () => invoke<string>("mc_snapshot"),
  mcConfig: () => invoke<string | null>("mc_config"),
  mcSubscribe: (onEvent: Channel<McEvent>) => invoke<void>("mc_subscribe", { onEvent }),
  /** Folders a later `colony <folder>` launch hands to this window (single instance). */
  /** The Omarchy theme and font now (`null` off Omarchy), then on every switch. */
  omarchySubscribe: (onEvent: Channel<OmarchyTheme | null>) => invoke<void>("omarchy_subscribe", { onEvent }),
  /** Settings → Omarchy integration: what Install / Remove would do, then do it (src-tauri/src/omarchy_shell.rs). */
  omarchyIntegrationPlan: (action: "install" | "remove") => invoke<OmarchyPlan>("omarchy_integration_plan", { action }),
  omarchyIntegrationApply: (action: string) => invoke<string[]>("omarchy_integration_apply", { action }),
  /** This window's mission, open gates and live launches, for the omarchy-shell bar panel (Omarchy only). */
  shellStatusSet: (status: ShellStatus) => invoke<void>("shell_status_set", { status }),
  instanceSubscribe: (onEvent: Channel<InstanceEvent>) => invoke<void>("instance_subscribe", { onEvent }),
  /** On Hyprland, ask the compositor to focus this window (src-tauri/src/hyprland.rs). */
  windowRaise: () => invoke<void>("window_raise"),
  termLaunch: (o: { kind: "interactive" | "run-plan-all"; engine: string; model?: string; prompt?: string; resume?: string; dryRun?: boolean }) =>
    invoke<TermLaunch>("term_launch", { kind: o.kind, engine: o.engine, model: o.model || null, prompt: o.prompt || null, resume: o.resume || null, dryRun: o.dryRun ?? null }),
  commandsCatalog: () => invoke<CommandsCatalog>("commands_catalog"),
  chatSessions: (vendor = "claude") => invoke<ChatList>("chat_sessions", { vendor }),
  /** `{ unsupported }` is the version of an engine without group chat. */
  chatGroups: <T>(call: GroupCall) => invoke<T | { unsupported: string }>("chat_groups", { call }),
  /** `hostEnv`: start `command` with the environment it would have outside an AppImage. */
  ptySpawn: (cols: number, rows: number, onEvent: Channel<PtyEvent>, command?: string[], cwd?: string, hostEnv?: boolean) =>
    invoke<number>("pty_spawn", { cols, rows, command: command ?? null, cwd: cwd ?? null, hostEnv: hostEnv ?? null, onEvent }),
  ptyWrite: (id: number, data: string) => invoke<void>("pty_write", { id, data }),
  ptyResize: (id: number, cols: number, rows: number) => invoke<void>("pty_resize", { id, cols, rows }),
  ptyKill: (id: number) => invoke<void>("pty_kill", { id }),
  /** The shell's current folder (Linux /proc), null when the session is gone. */
  ptyCwd: (id: number) => invoke<string | null>("pty_cwd", { id }),
  agentStart: (o: { backend: string; maxTicks: number; cwd?: string; onLimit?: string; model?: string; command?: RunCommand; note?: string; onEvent: Channel<AgentEvent> }) =>
    invoke<AgentStarted>("agent_start", {
      backend: o.backend,
      maxTicks: o.maxTicks,
      cwd: o.cwd ?? null,
      onLimit: o.onLimit || null,
      model: o.model || null,
      command: o.command ?? null,
      note: o.note || null,
      onEvent: o.onEvent,
    }),
  queueMode: () => invoke<QueueMode>("queue_mode"),
  queueGates: (backend: string, cwd?: string) => invoke<QueueGates>("queue_gates", { backend, cwd: cwd ?? null }),
  agentBackends: () => invoke<BackendChoice[]>("agent_backends"),
  /** `source: "policy"`: a pre-answer from the folder setting (driver protocol 1.4.0), never the operator's. */
  agentReply: (runId: number, askId: string, reply: number | string, source?: "policy") => invoke<void>("agent_reply", { runId, askId, reply, source: source ?? null }),
  agentStop: (runId: number) => invoke<void>("agent_stop", { runId }),
  /** Driver protocol 1.5.0: end the run after the current tick (send only to a 1.5.0+ run). */
  agentStopAfterTick: (runId: number) => invoke<void>("agent_stop_after_tick", { runId }),
  agentKill: (runId: number) => invoke<void>("agent_kill", { runId }),
  settingsGet: () => invoke<SettingsInfo>("settings_get"),
  settingsEnsure: () => invoke<string>("settings_ensure"),
  settingsSetSkin: (skin: string) => invoke<string>("settings_set_skin", { skin }),
  settingsSetTitleBar: (mode: string) => invoke<string>("settings_set_title_bar", { mode }),
  /** The saved `ui.titleBar`, what the next start opens with (always native on a tiling WM), and that WM. */
  settingsTitleBar: () => invoke<{ saved: string | null; next: "native" | "custom"; tilingWm: string | null }>("settings_title_bar"),
  settingsSetLayout: (patch: Partial<Record<keyof LayoutSettings, unknown>>) => invoke<LayoutSettings>("settings_set_layout", { patch }),
  /** Settings → Editor and files: `editor.command`, `editor.terminal` or `fileManager`; null clears it. */
  settingsSetEditor: (key: "editor.command" | "editor.terminal" | "fileManager", value: unknown) => invoke<SettingsInfo>("settings_set_editor", { key, value }),
  kitConfigRead: () => invoke<KitConfigInfo>("kit_config_read"),
  /** A form edit: one field's value, written as a targeted text patch (the rest of the file keeps its bytes). */
  kitConfigSet: (path: string, value: unknown) => invoke<KitConfigInfo>("kit_config_set", { path, value }),
  /** The raw editor's save: written verbatim once it parses as a JSON object; `base` is the text it started from (null: no file). */
  kitConfigWriteRaw: (text: string, base: string | null) => invoke<KitConfigInfo>("kit_config_write_raw", { text, base }),
  contextConfigRead: () => invoke<ContextConfigInfo>("context_config_read"),
  /** A kit settings form edit: one allowlisted value (null clears a clearable one), written as a targeted text edit. */
  contextConfigSet: (path: string, value: unknown) => invoke<ContextConfigInfo>("context_config_set", { path, value }),
  settingsWorkspace: () => invoke<WorkspaceSettings>("settings_workspace"),
  settingsSetWorkspace: (patch: Record<string, unknown>) => invoke<WorkspaceSettings>("settings_set_workspace", { patch }),
  contextSources: (cwd: string, engine: string) => invoke<ContextReport>("context_sources", { cwd, engine }),
  openInEditor: (path: string) => invoke<EditorLaunch>("open_in_editor", { path }),
  fileManagerLaunch: () => invoke<FileManagerLaunch>("file_manager_launch"),
  /** COLONY_SMOKE only: the same lookup with `path` as the PATH (refused when the smoke is off). */
  smokeFileManagerLaunch: (path: string) => invoke<FileManagerLaunch>("smoke_file_manager_launch", { path }),
  /** A new Colony window on `folder`, or on the welcome screen (newwindow.rs). */
  spawnNewWindow: (folder?: string) => invoke<NewWindowLaunch>("spawn_new_window", { folder: folder ?? null }),
  reviewTicks: () => invoke<TickReview[]>("review_ticks"),
  reviewFile: (runId: number, tick: number, path: string, oldPath?: string) =>
    invoke<FileVersions>("review_file", { runId, tick, path, oldPath: oldPath ?? null }),
  reviewPatch: (runId: number, tick: number) => invoke<string>("review_patch", { runId, tick }),
  gitStatus: () => invoke<GitStatus>("git_status"),
  gitMarks: () => invoke<GitMarks>("git_marks"),
  gitDiff: (path?: string) => invoke<string>("git_diff", { path: path ?? null }),
  gitGraph: (skip: number, limit: number) => invoke<GraphPage>("git_graph", { skip, limit }),
  gitCommitDetail: (hash: string) => invoke<CommitDetail>("git_commit_detail", { hash }),
  gitCommitDiff: (hash: string, path: string) => invoke<string>("git_commit_diff", { hash, path }),
  /** `agent-kit conflicts --json` in the folder (kit packages/cli/src/conflicts): read-only. */
  conflictsList: () => invoke<ConflictsListing>("conflicts_list"),
  /** `agent-kit conflicts propose <path> --json`: a zero-tool session; writes nothing. */
  conflictsPropose: (path: string, backend: string, verify: boolean) => invoke<ProposeResult>("conflicts_propose", { path, backend, verify }),
  gitMergeAbort: () => invoke<string>("git_merge_abort"),
  gitCommit: (message: string, stageAll: boolean) => invoke<string>("git_commit", { message, stageAll }),
  gitPush: (typedConfirm?: string) => invoke<string>("git_push", { typedConfirm: typedConfirm ?? null }),
};

export { Channel };

/** `src-tauri/src/omarchy.rs` Theme: the Omarchy palette as skin tokens, and the monospace font. */
export interface OmarchyTheme {
  name: string | null;
  mode: "dark" | "light";
  tokens: Record<string, string>;
  font: string | null;
}

/** `src-tauri/src/instance.rs` InstanceEvent. */
export type InstanceEvent = { kind: "open"; folder: string } | { kind: "show"; view: string } | { kind: "focus"; tab: string };

/** `src-tauri/src/omarchy_shell.rs` Plan: every step listed before it runs. */
export interface OmarchyPlan {
  action: "install" | "remove";
  widget: string;
  menu: string;
  /** The installed widget's version (ours only); Update installs `shippedVersion`. */
  widgetVersion: string | null;
  shippedVersion: string;
  steps: { kind: "write" | "remove" | "run"; target: string }[];
  blocked: string | null;
}

/** Off during the COLONY_SMOKE run, so a smoke window never takes keyboard input. */
export const focusPolicy = { enabled: true };

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) el.append(c);
  return el;
}
