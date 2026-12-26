//! omarchy-shell integration (kit ADR 2026-10-23 Omarchy reference platform, o3): a bar
//! widget, menu entries, and the status they read. Everything here is opt-in from
//! `Settings → Omarchy integration…`, which shows the plan (every file and command) before it
//! runs, and has a matching Remove.
//!
//! - **Status:** each Colony window on Omarchy keeps `$XDG_RUNTIME_DIR/colony/<pid>/status.json`
//!   (open gates, live runs and chats, folder, mission summary), removed on exit. `colony status
//!   --bar` aggregates the live ones as Waybar-style JSON plus a versioned per-window list
//!   (`schemaVersion`, `windowList`); Colony's own runtime dir, nothing under Omarchy's.
//! - **Bar panel commands:** `colony --run-plan` / `--run-queue` / `--inbox` reach the running
//!   window through the single-instance socket (instance.rs) and only open the dialog there.
//!   `colony --focus-tab=<tab> --window=<pid>` reaches that window's control socket
//!   (`$XDG_RUNTIME_DIR/colony/<pid>/control.sock`, same protocol), so a `--new-instance`
//!   window answers too; it never starts a window.
//! - **Bar widget:** a third-party omarchy-shell plugin, `~/.config/omarchy/plugins/missionkit.colony/`
//!   (`packaging/omarchy/missionkit.colony/`, valid for `omarchy plugin validate`), then
//!   `omarchy-shell shell rescanPlugins` and `omarchy-plugin-enable`, so Omarchy's own
//!   tooling places it in `shell.json` (Colony never edits that canonical, unmerged file).
//! - **Menu entries:** a block between `// colony:begin` and `// colony:end` in
//!   `~/.config/omarchy/extensions/omarchy-menu.jsonc`, right after its opening brace, every
//!   entry with a trailing comma (the menu's JSONC reader drops full-line comments and
//!   trailing commas). A `colony` entry of the user's own outside the markers blocks it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const PLUGIN_ID: &str = "missionkit.colony";
const PLUGIN_MANIFEST: &str = include_str!("../../packaging/omarchy/missionkit.colony/manifest.json");
const PLUGIN_QML: &str = include_str!("../../packaging/omarchy/missionkit.colony/Colony.qml");
/// The popup's content (a file of its own so it can be drawn without the layer-shell popup).
const PLUGIN_BODY: &str = include_str!("../../packaging/omarchy/missionkit.colony/PanelBody.qml");
/// The panel's pure logic (parse `status --bar`, rows, the argv of each command).
const PLUGIN_MODEL: &str = include_str!("../../packaging/omarchy/missionkit.colony/Model.js");
/// The Colony mark at bar size, next to `Colony.qml`, which tints it with the bar colours.
const PLUGIN_ICON: &str = include_str!("../../packaging/omarchy/missionkit.colony/colony-icon.svg");
const PLUGIN_ICON_FILE: &str = "colony-icon.svg";
/// The menu's icon for Colony: Nerd Font `fae-planet` (U+E22E), a ringed planet, the glyph
/// closest to the Colony mark. The menu JSONC takes a font glyph only (no image path), so the
/// menu cannot show the mark itself; the bar widget does.
const MENU_GLYPH: char = '\u{e22e}';
/// The line of `Colony.qml` that names the command the widget runs (`widget_qml` rewrites it).
const QML_COMMAND_LINE: &str = "  readonly property string colonyCommand: \"colony\"\n";
/// The command name when this binary's own name cannot be used.
const DEFAULT_COMMAND: &str = "colony";
const BEGIN: &str = "// colony:begin";
const END: &str = "// colony:end";
const OMARCHY_BIN: &str = "/usr/share/omarchy/bin";

fn plugin_dir(home: &Path) -> PathBuf {
    home.join(".config/omarchy/plugins").join(PLUGIN_ID)
}

fn menu_file(home: &Path) -> PathBuf {
    home.join(".config/omarchy/extensions/omarchy-menu.jsonc")
}

/// The command the menu entries and the bar widget run: the file name of this binary
/// (`exe`), so an install under another name gets entries that start it and not whatever
/// else is called `colony` on PATH. The AUR package `missionkit-colony-bin` installs
/// `/usr/bin/colony-hde`, because `/usr/bin/colony` belongs to another project's package.
/// A name that is not a plain command word falls back to `colony`.
pub fn command_name(exe: Option<&Path>) -> String {
    let name = exe.and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // Linux appends this to the path of a binary that was replaced while it runs.
    let name = name.strip_suffix(" (deleted)").unwrap_or(&name);
    let plain = !name.is_empty() && !name.starts_with(['-', '.']) && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if plain { name.to_string() } else { DEFAULT_COMMAND.into() }
}

/// `Colony.qml` with `command` as the command the widget polls and starts.
fn widget_qml(command: &str) -> String {
    PLUGIN_QML.replacen(QML_COMMAND_LINE, &format!("  readonly property string colonyCommand: \"{command}\"\n"), 1)
}

/// The menu block, markers included, one line per entry. The entries run `command`; their
/// keys stay `colony` and `colony.*` under any command name.
pub fn menu_block(command: &str) -> String {
    let when = format!(r#""when":"command -v {command}""#);
    let rows = [
        format!(r#""colony": {{"icon":"{MENU_GLYPH}","label":"Colony","description":"Mission Kit cockpit",{when}}},"#),
        format!(r#""colony.open": {{"icon":"{MENU_GLYPH}","label":"Open Colony","description":"Focus the Colony window, or start it",{when},"action":"{command}"}},"#),
        format!(r#""colony.inbox": {{"icon":"{}","label":"Colony Inbox","description":"Open HITL gates of the running windows",{when},"action":"{command} --inbox"}},"#, '\u{f009a}'),
        format!(r#""colony.folder": {{"icon":"{}","label":"Open folder in Colony","description":"Pick a folder in the running window",{when},"action":"{command} --open-folder"}},"#, '\u{f07b}'),
    ];
    let mut out = format!("  {BEGIN} (written by Colony: Settings → Omarchy integration…; its Remove deletes this block)\n");
    for r in rows {
        out.push_str("  ");
        out.push_str(&r);
        out.push('\n');
    }
    out.push_str("  ");
    out.push_str(END);
    out.push('\n');
    out
}

/// The text without Colony's marked block (and whether there was one).
fn strip_block(text: &str) -> (String, bool) {
    let mut out = String::with_capacity(text.len());
    let (mut inside, mut found) = (false, false);
    for line in text.split_inclusive('\n') {
        let t = line.trim_start();
        if !inside && t.starts_with(BEGIN) {
            inside = true;
            found = true;
            continue;
        }
        if inside {
            if t.starts_with(END) {
                inside = false;
            }
            continue;
        }
        out.push_str(line);
    }
    (out, found)
}

/// A `"colony"` / `"colony.*"` key outside Colony's block: the user's own entry.
fn has_own_colony_key(text: &str) -> bool {
    text.lines().filter(|l| !l.trim_start().starts_with("//")).any(|l| l.contains("\"colony\"") || l.contains("\"colony."))
}

/// The menu file with Colony's block (replacing an older one); `Err` when it cannot be placed.
pub fn menu_with_block(current: Option<&str>, command: &str) -> Result<String, String> {
    let Some(text) = current else { return Ok(format!("{{\n{}}}\n", menu_block(command))) };
    let (rest, _) = strip_block(text);
    if has_own_colony_key(&rest) {
        return Err("the menu file already has a \"colony\" entry of its own; Colony leaves it alone".into());
    }
    // The first `{` on a line that is not a comment opens the object.
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if !line.trim_start().starts_with("//") {
            if let Some(i) = line.find('{') {
                let at = offset + i + 1;
                let nl = if rest[at..].starts_with('\n') { 1 } else { 0 };
                let split = at + nl;
                let lead = if nl == 1 { "" } else { "\n" };
                return Ok(format!("{}{lead}{}{}", &rest[..split], menu_block(command), &rest[split..]));
            }
        }
        offset += line.len();
    }
    Err("the menu file has no JSON object to add to".into())
}

/// One step of a plan, as the panel lists it before anything runs.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    /// `write`, `remove` or `run`.
    pub kind: String,
    /// The file path, or the command line.
    pub target: String,
    #[serde(skip)]
    contents: Option<String>,
    #[serde(skip)]
    argv: Vec<String>,
}

impl Step {
    fn write(path: PathBuf, contents: String) -> Self {
        Step { kind: "write".into(), target: path.display().to_string(), contents: Some(contents), argv: vec![] }
    }
    fn remove(path: PathBuf) -> Self {
        Step { kind: "remove".into(), target: path.display().to_string(), contents: None, argv: vec![] }
    }
    fn run(argv: &[&str]) -> Self {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        Step { kind: "run".into(), target: argv.join(" "), contents: None, argv }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// `install` or `remove`.
    pub action: String,
    /// `absent`, `installed` or `conflict: <why>`.
    pub widget: String,
    pub menu: String,
    pub steps: Vec<Step>,
    /// Why nothing can run (both parts in conflict, or nothing to remove).
    pub blocked: Option<String>,
    /// The installed widget's manifest version (ours only); an older one than
    /// `shipped_version` is updated by Install (the Update button), never on its own.
    pub widget_version: Option<String>,
    /// The widget version this Colony ships.
    pub shipped_version: String,
}

/// The widget version this Colony ships (its manifest).
fn shipped_version() -> String {
    manifest_version(PLUGIN_MANIFEST).unwrap_or_default()
}

fn bin(name: &str) -> String {
    let p = Path::new(OMARCHY_BIN).join(name);
    if p.exists() { p.display().to_string() } else { name.to_string() }
}

/// The widget's state: ours (manifest id matches), absent, or someone else's directory.
fn widget_state(home: &Path) -> String {
    let dir = plugin_dir(home);
    if !dir.exists() {
        return "absent".into();
    }
    #[derive(Deserialize)]
    struct Id {
        id: String,
    }
    match std::fs::read_to_string(dir.join("manifest.json")).ok().and_then(|t| serde_json::from_str::<Id>(&t).ok()) {
        Some(m) if m.id == PLUGIN_ID => "installed".into(),
        _ => format!("conflict: {} exists and is not Colony's plugin", dir.display()),
    }
}

fn menu_state(home: &Path) -> (String, Option<String>) {
    let text = std::fs::read_to_string(menu_file(home)).ok();
    match text.as_deref() {
        None => ("absent".into(), None),
        Some(t) => {
            let (rest, found) = strip_block(t);
            if has_own_colony_key(&rest) {
                ("conflict: the menu file already has a \"colony\" entry of its own".into(), text)
            } else if found {
                ("installed".into(), text)
            } else {
                ("absent".into(), text)
            }
        }
    }
}

/// The plugin's files, in the order Install writes them: what the entry point loads first, and
/// `Colony.qml` last, since the shell reloads the plugin on a QML change.
fn plugin_files(command: &str) -> Vec<(&'static str, String)> {
    vec![
        ("manifest.json", PLUGIN_MANIFEST.into()),
        (PLUGIN_ICON_FILE, PLUGIN_ICON.into()),
        ("Model.js", PLUGIN_MODEL.into()),
        ("PanelBody.qml", PLUGIN_BODY.into()),
        ("Colony.qml", widget_qml(command)),
    ]
}

/// The `version` of a plugin manifest.
fn manifest_version(text: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(text).ok()?.get("version")?.as_str().map(str::to_string)
}

/// The version of the widget installed under `home`, when it is ours.
fn installed_version(home: &Path) -> Option<String> {
    manifest_version(&std::fs::read_to_string(plugin_dir(home).join("manifest.json")).ok()?)
}

/// What Install would do under `home` (also an update: our files are rewritten). The widget
/// and the menu entries run `command` (`command_name`).
pub fn install_plan(home: &Path, command: &str) -> Plan {
    let widget = widget_state(home);
    let (menu, text) = menu_state(home);
    let mut steps = Vec::new();
    if !widget.starts_with("conflict") {
        let dir = plugin_dir(home);
        for (name, contents) in plugin_files(command) {
            steps.push(Step::write(dir.join(name), contents));
        }
    }
    if !menu.starts_with("conflict") {
        if let Ok(next) = menu_with_block(text.as_deref(), command) {
            steps.push(Step::write(menu_file(home), next));
        }
    }
    if !widget.starts_with("conflict") {
        steps.push(Step::run(&[bin("omarchy-shell").as_str(), "shell", "rescanPlugins"]));
        steps.push(Step::run(&[bin("omarchy-plugin-enable").as_str(), PLUGIN_ID]));
    }
    let blocked = steps.is_empty().then(|| "Both the bar widget and the menu entries are blocked by files of your own.".to_string());
    let widget_version = (widget == "installed").then(|| installed_version(home)).flatten();
    Plan { action: "install".into(), widget, menu, steps, blocked, widget_version, shipped_version: shipped_version() }
}

/// What Remove would do: only Colony's own files and block.
pub fn remove_plan(home: &Path) -> Plan {
    let widget = widget_state(home);
    let (menu, text) = menu_state(home);
    let mut steps = Vec::new();
    if widget == "installed" {
        steps.push(Step::run(&[bin("omarchy-plugin-disable").as_str(), PLUGIN_ID]));
        let dir = plugin_dir(home);
        // The entry point first, so the shell never reloads it against half its files.
        for (name, _) in plugin_files(DEFAULT_COMMAND).into_iter().rev() {
            steps.push(Step::remove(dir.join(name)));
        }
        steps.push(Step::remove(dir));
    }
    if menu == "installed" {
        if let Some(t) = text {
            steps.push(Step::write(menu_file(home), strip_block(&t).0));
        }
    }
    if widget == "installed" {
        steps.push(Step::run(&[bin("omarchy-shell").as_str(), "shell", "rescanPlugins"]));
    }
    let blocked = steps.is_empty().then(|| "Nothing of Colony's is installed.".to_string());
    let widget_version = (widget == "installed").then(|| installed_version(home)).flatten();
    Plan { action: "remove".into(), widget, menu, steps, blocked, widget_version, shipped_version: shipped_version() }
}

fn write_atomic(path: &Path, contents: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("colony-tmp-{}", std::process::id()));
    std::fs::write(&tmp, contents)?;
    std::fs::rename(&tmp, path)
}

/// Run a plan's steps in order; a failed command is reported and the rest still runs
/// (files stay as written, the report says what to run by hand).
pub fn apply<R: Fn(&[String]) -> Result<String, String>>(plan: &Plan, run: R) -> Vec<String> {
    let mut report = Vec::new();
    for s in &plan.steps {
        let r = match s.kind.as_str() {
            "write" => write_atomic(Path::new(&s.target), s.contents.as_deref().unwrap_or("")).map(|_| format!("wrote {}", s.target)).map_err(|e| e.to_string()),
            "remove" => {
                let p = Path::new(&s.target);
                let r = if p.is_dir() { std::fs::remove_dir(p) } else { std::fs::remove_file(p) };
                match r {
                    Ok(()) => Ok(format!("removed {}", s.target)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(format!("already gone: {}", s.target)),
                    Err(e) => Err(e.to_string()),
                }
            }
            _ => run(&s.argv).map(|out| format!("ran {}{}", s.target, if out.trim().is_empty() { String::new() } else { format!(": {}", out.trim()) })),
        };
        report.push(match r {
            Ok(m) => m,
            Err(e) => format!("failed: {} ({e})", s.target),
        });
    }
    report
}

fn run_command(argv: &[String]) -> Result<String, String> {
    let (cmd, args) = argv.split_first().ok_or("empty command")?;
    let out = std::process::Command::new(cmd).args(args).stdin(std::process::Stdio::null()).output().map_err(|e| e.to_string())?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text) } else { Err(text.trim().to_string()) }
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or_else(|| "HOME is not set".into())
}

fn omarchy_only() -> Result<(), String> {
    if crate::omarchy::detected() { Ok(()) } else { Err("Omarchy is not installed here".into()) }
}

/// The plan for `install` or `remove`, listed before anything runs.
#[tauri::command]
pub fn omarchy_integration_plan(action: String) -> Result<Plan, String> {
    omarchy_only()?;
    let home = home()?;
    match action.as_str() {
        "install" => Ok(install_plan(&home, &command_name(std::env::current_exe().ok().as_deref()))),
        "remove" => Ok(remove_plan(&home)),
        _ => Err(format!("unknown action {action}")),
    }
}

/// Run the plan for `action` (recomputed now) after the user confirmed the listed one.
#[tauri::command(async)]
pub fn omarchy_integration_apply(action: String) -> Result<Vec<String>, String> {
    let plan = omarchy_integration_plan(action)?;
    if let Some(why) = plan.blocked {
        return Err(why);
    }
    Ok(apply(&plan, run_command))
}

// ---- status ----------------------------------------------------------------------------

/// `status.json` version: 2 adds the mission summary, the live launches and `control`.
const STATUS_VERSION: u32 = 2;
/// `colony status --bar` `schemaVersion`. Absent means the shape from before the panel
/// (`text`, `tooltip`, `class`, `gates`, `runs`, `windows`), which every version still carries.
pub const BAR_SCHEMA_VERSION: u32 = 1;
/// Caps on what one window may put in front of the bar (the status files are plain files in
/// the user's runtime dir; the panel shows them as text only).
const MAX_WINDOWS: usize = 8;
const MAX_LAUNCHES: usize = 12;
const MAX_LABEL: usize = 80;
const MAX_NEXT: usize = 160;
/// Each window's control socket, next to its status file.
const CONTROL_SOCKET: &str = "control.sock";
/// Whether this window serves its control socket (set once it is bound).
static CONTROL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The window's current mission: the HANDOFF plan, its progress and the next to-do.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Mission {
    pub plan: String,
    pub done: u32,
    pub total: u32,
    pub next: Option<String>,
}

/// A live launch of the window: an agent run (`run`), a queue run (`queue`) or an agent chat
/// in a terminal tab (`chat`). `tab` is the center tab a click focuses.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchRow {
    pub tab: String,
    pub kind: String,
    pub label: String,
    /// `starting`, `running` or `gate`.
    pub state: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub v: u32,
    pub pid: u32,
    pub folder: Option<String>,
    pub gates: u32,
    pub runs: u32,
    /// The window answers `colony --focus-tab=… --window=<pid>` on its control socket.
    pub control: bool,
    pub mission: Option<Mission>,
    pub launches: Vec<LaunchRow>,
}

/// What the frontend reports for this window (`shell_status_set`).
#[derive(Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusInput {
    pub folder: Option<String>,
    pub gates: u32,
    pub runs: u32,
    pub mission: Option<Mission>,
    pub launches: Vec<LaunchRow>,
}

/// One line of plain text: control characters become spaces, runs of spaces one, and it is
/// cut to `max` characters (with an ellipsis).
fn clean(text: &str, max: usize) -> String {
    let flat: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let flat = flat.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn clean_mission(m: &Mission) -> Option<Mission> {
    let plan = clean(&m.plan, MAX_LABEL);
    if plan.is_empty() {
        return None;
    }
    let total = m.total.min(10_000);
    let next = m.next.as_deref().map(|n| clean(n, MAX_NEXT)).filter(|n| !n.is_empty());
    Some(Mission { plan, done: m.done.min(total), total, next })
}

/// The launches the bar may show: known kinds and states, a tab the window can focus, capped.
fn clean_launches(rows: &[LaunchRow]) -> Vec<LaunchRow> {
    rows.iter()
        .filter(|r| crate::instance::valid_tab(&r.tab) && matches!(r.kind.as_str(), "run" | "queue" | "chat") && matches!(r.state.as_str(), "starting" | "running" | "gate"))
        .take(MAX_LAUNCHES)
        .map(|r| LaunchRow { tab: r.tab.clone(), kind: r.kind.clone(), label: clean(&r.label, MAX_LABEL), state: r.state.clone() })
        .collect()
}

/// `$XDG_RUNTIME_DIR/colony`, when there is a runtime dir.
fn runtime_base() -> Option<PathBuf> {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p| p.is_absolute() && p.is_dir()).map(|p| p.join("colony"))
}

/// This window's status file.
pub fn status_path() -> Option<PathBuf> {
    runtime_base().map(|b| b.join(std::process::id().to_string()).join("status.json"))
}

/// This window's control socket (beside its status file).
pub fn control_socket_path() -> Option<PathBuf> {
    runtime_base().map(|b| b.join(std::process::id().to_string()).join(CONTROL_SOCKET))
}

/// Mode 0700 has no equivalent here: refuse rather than make a folder others can open.
#[cfg(not(unix))]
pub fn ensure_runtime_dir(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "owner-only folders are not supported on this platform"))
}

/// Make this window's runtime dir (owner only) for its status file and control socket.
#[cfg(unix)]
pub fn ensure_runtime_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    match path.parent() {
        Some(dir) => std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir),
        None => Ok(()),
    }
}

/// The control socket is bound: the status file says so from now on.
pub fn set_control(on: bool) {
    CONTROL.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// Keep this window's status for the bar widget (Omarchy only; a no-op elsewhere).
#[tauri::command]
pub fn shell_status_set(status: StatusInput) -> Result<(), String> {
    if !crate::omarchy::detected() {
        return Ok(());
    }
    let Some(path) = status_path() else { return Ok(()) };
    let s = Status {
        v: STATUS_VERSION,
        pid: std::process::id(),
        folder: status.folder,
        gates: status.gates,
        runs: status.runs,
        control: CONTROL.load(std::sync::atomic::Ordering::Relaxed),
        mission: status.mission.as_ref().and_then(clean_mission),
        launches: clean_launches(&status.launches),
    };
    ensure_runtime_dir(&path).map_err(|e| e.to_string())?;
    write_atomic(&path, &serde_json::to_string(&s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// The status of every live window under `base`. `control` holds only while the window's
/// control socket is there.
fn live_statuses(base: &Path) -> Vec<Status> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(base).into_iter().flatten().flatten() {
        let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() else { continue };
        if !crate::hostreq::pid_alive(pid) {
            continue;
        }
        let Some(mut s) = std::fs::read_to_string(e.path().join("status.json")).ok().and_then(|t| serde_json::from_str::<Status>(&t).ok()) else { continue };
        if s.pid == pid {
            s.control = s.control && s.v >= STATUS_VERSION && e.path().join(CONTROL_SOCKET).exists();
            out.push(s);
        }
    }
    out.sort_by_key(|s| s.pid);
    out
}

/// The folder's last component, for humans.
fn folder_name(folder: Option<&str>) -> Option<String> {
    folder.and_then(|f| Path::new(f).file_name()).map(|n| clean(&n.to_string_lossy(), MAX_LABEL))
}

/// One window of `windowList`.
fn window_json(s: &Status) -> serde_json::Value {
    serde_json::json!({
        "pid": s.pid,
        "folder": folder_name(s.folder.as_deref()),
        "path": s.folder.as_deref().map(|f| clean(f, 400)),
        "gates": s.gates,
        "runs": s.runs,
        "control": s.control,
        "mission": s.mission.as_ref().and_then(clean_mission),
        "launches": clean_launches(&s.launches),
    })
}

/// Waybar-style JSON for the bar widget: the counts the 1.1.0 widget reads (`text`,
/// `tooltip`, `class`, `gates`, `runs`, `windows`), and from `schemaVersion` 1 the panel's
/// `windowList` (one entry per live window, at most `MAX_WINDOWS`).
pub fn bar_json(all: &[Status]) -> serde_json::Value {
    let gates: u32 = all.iter().map(|s| s.gates).sum();
    let runs: u32 = all.iter().map(|s| s.runs).sum();
    let plural = |n: u32, w: &str| format!("{n} {w}{}", if n == 1 { "" } else { "s" });
    let tooltip = if all.is_empty() {
        "Colony is not running".to_string()
    } else {
        all.iter()
            .map(|s| {
                let name = folder_name(s.folder.as_deref()).unwrap_or_else(|| "no folder".into());
                format!("{name}: {}, {}", plural(s.gates, "gate"), plural(s.runs, "run"))
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let class = if all.is_empty() { "none" } else if gates > 0 { "gate" } else if runs > 0 { "running" } else { "idle" };
    serde_json::json!({
        "schemaVersion": BAR_SCHEMA_VERSION,
        "text": if gates > 0 { gates.to_string() } else { String::new() },
        "tooltip": tooltip,
        "class": class,
        "gates": gates,
        "runs": runs,
        "windows": all.len(),
        "windowList": all.iter().take(MAX_WINDOWS).map(window_json).collect::<Vec<_>>(),
    })
}

/// `colony status [--bar]`: print the aggregate status, no GUI.
pub fn cli_main() -> i32 {
    let all = runtime_base().map(|b| live_statuses(&b)).unwrap_or_default();
    println!("{}", bar_json(&all));
    0
}

// ---- focus a tab from the bar --------------------------------------------------------------

const FOCUS_FLAG: &str = "--focus-tab=";
const WINDOW_FLAG: &str = "--window=";

/// `colony --focus-tab=<tab> [--window=<pid>]`: the tab and window asked for, `None` when the
/// command line is not a focus request, `Err` when it is a bad one.
pub fn focus_request<I: IntoIterator<Item = String>>(args: I) -> Option<Result<(String, Option<u32>), String>> {
    let args: Vec<String> = args.into_iter().collect();
    let tab = args.iter().find_map(|a| a.strip_prefix(FOCUS_FLAG))?;
    if !crate::instance::valid_tab(tab) {
        return Some(Err(format!("not a tab id: {tab:?} (run:<n> or term:<n>)")));
    }
    let pid = match args.iter().find_map(|a| a.strip_prefix(WINDOW_FLAG)) {
        None => None,
        Some(p) => match p.parse::<u32>() {
            Ok(n) if n > 0 => Some(n),
            _ => return Some(Err(format!("not a window pid: {p:?}"))),
        },
    };
    Some(Ok((tab.to_string(), pid)))
}

/// Where a focus request goes: the window's control socket, or the single-instance socket.
fn focus_socket(base: Option<&Path>, pid: Option<u32>) -> Option<PathBuf> {
    match pid {
        Some(p) => base.map(|b| b.join(p.to_string()).join(CONTROL_SOCKET)),
        None => crate::instance::socket_path(),
    }
}

/// Run a focus request: 0 when the window took it, 1 otherwise. Never opens a window.
pub fn focus_main(tab: &str, pid: Option<u32>) -> i32 {
    let Some(path) = focus_socket(runtime_base().as_deref(), pid) else {
        eprintln!("colony: no running Colony window to ask");
        return 1;
    };
    match crate::instance::send(&path, crate::instance::FOCUS_TAB, Some(tab)) {
        Ok(true) => 0,
        Ok(false) => {
            eprintln!("colony: the window declined {tab}");
            1
        }
        Err(e) => {
            eprintln!("colony: no Colony window answers at {} ({e})", path.display());
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("colony-omarchy-shell-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The menu's own reader (MenuModel.js stripJsonc): full-line comments and trailing commas go.
    fn strip_jsonc(raw: &str) -> String {
        let no_comments: String = raw.split_inclusive('\n').filter(|l| !l.trim_start().starts_with("//")).collect();
        let mut out = String::new();
        let chars: Vec<char> = no_comments.chars().collect();
        for (i, c) in chars.iter().enumerate() {
            if *c == ',' && chars[i + 1..].iter().find(|c| !c.is_whitespace()).is_some_and(|n| *n == '}' || *n == ']') {
                continue;
            }
            out.push(*c);
        }
        out
    }

    const OMARCHY_TEMPLATE: &str = "{\n  // Extend the Quickshell Omarchy menu with JSONC.\n  // \"personal\": {\"icon\":\"\",\"label\":\"Personal\"},\n}\n";

    #[test]
    fn block_parses_in_the_template_an_empty_file_and_after_user_entries() {
        for current in [Some(OMARCHY_TEMPLATE), None, Some("{\n  \"mine\": {\"label\":\"Mine\",\"action\":\"x\"}\n}\n"), Some("{ \"mine\": {\"label\":\"Mine\"} }")] {
            let text = menu_with_block(current, "colony").unwrap();
            let v: serde_json::Value = serde_json::from_str(&strip_jsonc(&text)).unwrap_or_else(|e| panic!("{e}\n{text}"));
            assert_eq!(v["colony.inbox"]["action"], "colony --inbox");
            assert_eq!(v["colony"]["when"], "command -v colony");
            if let Some(c) = current {
                if c.contains("mine") {
                    assert!(v.get("mine").is_some());
                }
            }
        }
    }

    #[test]
    fn install_twice_keeps_one_block_and_remove_restores_the_file() {
        let once = menu_with_block(Some(OMARCHY_TEMPLATE), "colony").unwrap();
        let twice = menu_with_block(Some(&once), "colony").unwrap();
        assert_eq!(once, twice);
        assert_eq!(strip_block(&twice).0, OMARCHY_TEMPLATE);
    }

    #[test]
    fn a_colony_entry_of_the_users_own_blocks_the_menu() {
        let own = "{\n  \"colony\": {\"label\":\"My Colony\"},\n}\n";
        assert!(menu_with_block(Some(own), "colony").is_err());
        // Commented out it is not an entry.
        assert!(menu_with_block(Some("{\n  // \"colony\": {},\n}\n"), "colony").is_ok());
        assert!(menu_with_block(Some("// only a comment\n"), "colony").is_err());
    }

    #[test]
    fn the_command_is_this_binarys_own_name() {
        for (exe, want) in [
            ("/usr/bin/colony", "colony"),
            ("/usr/bin/colony-hde", "colony-hde"),
            ("/home/u/.local/share/colony/app/current/colony", "colony"),
            ("/tmp/.mount_ColonyAbC123/usr/bin/colony", "colony"),
            ("/usr/bin/colony-hde (deleted)", "colony-hde"),
            // Not a plain command word: never written into a menu action or the widget.
            ("/opt/x/my colony", "colony"),
            ("/opt/x/colony\";rm", "colony"),
            ("/opt/x/-colony", "colony"),
            ("/", "colony"),
        ] {
            assert_eq!(command_name(Some(Path::new(exe))), want, "{exe}");
        }
        assert_eq!(command_name(None), "colony");
    }

    /// Installed under another name (the AUR package's `/usr/bin/colony-hde`), the menu
    /// entries and the bar widget run that name, and nothing is left that runs `colony`.
    #[test]
    fn a_renamed_binary_gets_entries_and_a_widget_that_run_it() {
        let v: serde_json::Value = serde_json::from_str(&strip_jsonc(&menu_with_block(Some(OMARCHY_TEMPLATE), "colony-hde").unwrap())).unwrap();
        assert_eq!(v["colony"]["when"], "command -v colony-hde");
        assert_eq!(v["colony.open"]["action"], "colony-hde");
        assert_eq!(v["colony.inbox"]["action"], "colony-hde --inbox");
        assert_eq!(v["colony.folder"]["action"], "colony-hde --open-folder");
        for key in ["colony", "colony.open", "colony.inbox", "colony.folder"] {
            assert_eq!(v[key]["when"], "command -v colony-hde", "{key}");
        }

        // The shipped file names the default once, and every command the widget runs reads it:
        // the poll, and each panel command as argv built from it (Model.argv), never a shell line.
        assert_eq!(PLUGIN_QML.matches(QML_COMMAND_LINE).count(), 1);
        assert_eq!(widget_qml("colony"), PLUGIN_QML);
        assert!(PLUGIN_QML.contains("command: [root.colonyCommand, \"status\", \"--bar\"]"));
        assert!(PLUGIN_QML.contains("var argv = Model.argv(row, root.colonyCommand)"));
        assert!(PLUGIN_QML.contains("Util.execArgv(argv)"));
        assert!(PLUGIN_MODEL.contains("return [command, \"--focus-tab=\" + row.tab, \"--window=\" + row.pid]"));
        for (name, text) in [("Colony.qml", PLUGIN_QML), ("PanelBody.qml", PLUGIN_BODY), ("Model.js", PLUGIN_MODEL)] {
            let code: String = text.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
            assert!(!code.contains("\"colony\", ") && !code.contains("run(\"colony") && !code.contains("[\"colony\""), "a command in {name} does not read colonyCommand");
            assert!(!code.contains("bar.run("), "{name} runs a shell line; commands go as argv");
        }
        let qml = widget_qml("colony-hde");
        assert!(qml.contains("  readonly property string colonyCommand: \"colony-hde\"\n"));
        assert!(!qml.contains("colonyCommand: \"colony\""));

        let home = tmp("renamed");
        let p = install_plan(&home, "colony-hde");
        apply(&p, |_| Ok(String::new()));
        assert_eq!(std::fs::read_to_string(plugin_dir(&home).join("Colony.qml")).unwrap(), qml);
        assert!(std::fs::read_to_string(menu_file(&home)).unwrap().contains("\"action\":\"colony-hde --inbox\""));
        // Remove undoes it whatever name wrote it.
        apply(&remove_plan(&home), |_| Ok(String::new()));
        assert!(!plugin_dir(&home).exists());
        assert!(!std::fs::read_to_string(menu_file(&home)).unwrap().contains("colony"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn plans_on_a_scratch_home_list_every_file_and_command() {
        let home = tmp("plan");
        let p = install_plan(&home, "colony");
        assert_eq!((p.widget.as_str(), p.menu.as_str()), ("absent", "absent"));
        let targets: Vec<_> = p.steps.iter().map(|s| (s.kind.as_str(), s.target.replace(&home.display().to_string(), "~"))).collect();
        assert_eq!(targets[0], ("write", "~/.config/omarchy/plugins/missionkit.colony/manifest.json".into()));
        assert_eq!(targets[1], ("write", "~/.config/omarchy/plugins/missionkit.colony/colony-icon.svg".into()));
        assert_eq!(targets[2], ("write", "~/.config/omarchy/plugins/missionkit.colony/Model.js".into()));
        assert_eq!(targets[3], ("write", "~/.config/omarchy/plugins/missionkit.colony/PanelBody.qml".into()));
        // The entry point last: the shell reloads the plugin on its change.
        assert_eq!(targets[4], ("write", "~/.config/omarchy/plugins/missionkit.colony/Colony.qml".into()));
        assert_eq!(targets[5], ("write", "~/.config/omarchy/extensions/omarchy-menu.jsonc".into()));
        assert!(targets[6].1.ends_with("omarchy-shell shell rescanPlugins"));
        assert!(targets[7].1.ends_with("omarchy-plugin-enable missionkit.colony"));
        assert_eq!((p.widget_version.as_deref(), p.shipped_version.as_str()), (None, "1.2.0"));
        assert!(remove_plan(&home).blocked.is_some());

        // Apply with a recording runner: no omarchy command really runs.
        let ran = std::sync::Mutex::new(Vec::new());
        let report = apply(&p, |argv| {
            ran.lock().unwrap().push(argv.join(" "));
            Ok(String::new())
        });
        assert!(report.iter().all(|l| !l.starts_with("failed")), "{report:?}");
        assert_eq!(ran.lock().unwrap().len(), 2);
        assert_eq!(std::fs::read_to_string(plugin_dir(&home).join("Colony.qml")).unwrap(), PLUGIN_QML);
        assert_eq!(std::fs::read_to_string(plugin_dir(&home).join("colony-icon.svg")).unwrap(), PLUGIN_ICON);
        assert_eq!(std::fs::read_to_string(plugin_dir(&home).join("PanelBody.qml")).unwrap(), PLUGIN_BODY);
        assert_eq!(std::fs::read_to_string(plugin_dir(&home).join("Model.js")).unwrap(), PLUGIN_MODEL);
        assert_eq!(install_plan(&home, "colony").widget, "installed");
        assert_eq!(install_plan(&home, "colony").widget_version.as_deref(), Some("1.2.0"));
        assert_eq!(install_plan(&home, "colony").menu, "installed");

        let r = remove_plan(&home);
        assert!(r.steps[0].target.ends_with("omarchy-plugin-disable missionkit.colony"));
        assert!(r.steps.iter().any(|s| s.kind == "remove" && s.target.ends_with("missionkit.colony/colony-icon.svg")));
        assert!(r.steps.iter().any(|s| s.kind == "remove" && s.target.ends_with("missionkit.colony/PanelBody.qml")));
        assert!(r.steps.iter().any(|s| s.kind == "remove" && s.target.ends_with("missionkit.colony/Model.js")));
        assert!(r.steps[1].target.ends_with("missionkit.colony/Colony.qml"), "the entry point goes first: {:?}", r.steps[1]);
        let report = apply(&r, |_| Ok(String::new()));
        assert!(report.iter().all(|l| !l.starts_with("failed")), "{report:?}");
        assert!(!plugin_dir(&home).exists());
        let menu = std::fs::read_to_string(menu_file(&home)).unwrap();
        assert!(!menu.contains("colony"), "{menu}");
    }

    #[test]
    fn someone_elses_plugin_dir_is_never_touched() {
        let home = tmp("conflict");
        let dir = plugin_dir(&home);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("manifest.json"), r#"{"id":"someone.else"}"#).unwrap();
        let p = install_plan(&home, "colony");
        assert!(p.widget.starts_with("conflict"));
        assert!(p.steps.iter().all(|s| !s.target.contains("plugins/")), "{:?}", p.steps);
        assert!(remove_plan(&home).steps.iter().all(|s| !s.target.contains("plugins/")));
    }

    #[test]
    fn a_failed_command_is_reported_and_files_stay() {
        let home = tmp("fail");
        let report = apply(&install_plan(&home, "colony"), |_| Err("shell not running".into()));
        assert!(report.iter().any(|l| l.starts_with("failed:") && l.contains("shell not running")));
        assert!(plugin_dir(&home).join("manifest.json").exists());
    }

    fn st(v: u32, pid: u32, folder: Option<&str>, gates: u32, runs: u32) -> Status {
        Status { v, pid, folder: folder.map(str::to_string), gates, runs, ..Default::default() }
    }

    #[test]
    fn bar_json_sums_live_windows() {
        let none = bar_json(&[]);
        assert_eq!(none["class"], "none");
        assert_eq!(none["text"], "");
        assert_eq!(none["windowList"], serde_json::json!([]));
        let all = [st(1, 10, Some("/w/alpha"), 2, 1), st(1, 11, None, 0, 1)];
        let j = bar_json(&all);
        assert_eq!(j["text"], "2");
        assert_eq!(j["class"], "gate");
        assert_eq!(j["windows"], 2);
        assert_eq!(j["tooltip"], "alpha: 2 gates, 1 run\nno folder: 0 gates, 1 run");
    }

    /// The 1.1.0 widget reads `text`, `tooltip`, `class`, `gates`, `runs` and `windows` (a
    /// number): those keep their names and types; the panel's data is added beside them.
    #[test]
    fn bar_json_keeps_the_old_keys_and_adds_a_versioned_window_list() {
        let mut a = st(2, 10, Some("/w/alpha"), 1, 2);
        a.control = true;
        a.mission = Some(Mission { plan: "colony-local-models".into(), done: 5, total: 7, next: Some("l5 \u{2014} Colony bar widget".into()) });
        a.launches = vec![
            LaunchRow { tab: "run:3".into(), kind: "run".into(), label: "#3 colony-local-models".into(), state: "gate".into() },
            LaunchRow { tab: "term:2".into(), kind: "chat".into(), label: "claude".into(), state: "running".into() },
        ];
        let j = bar_json(&[a, st(1, 11, None, 0, 0)]);
        let keys: Vec<&str> = j.as_object().unwrap().keys().map(String::as_str).collect();
        for k in ["text", "tooltip", "class", "gates", "runs", "windows"] {
            assert!(keys.contains(&k), "{k} missing: {keys:?}");
        }
        assert!(j["windows"].is_u64() && j["gates"].is_u64() && j["runs"].is_u64() && j["text"].is_string() && j["tooltip"].is_string());
        assert_eq!(j["schemaVersion"], BAR_SCHEMA_VERSION);
        assert_eq!(BAR_SCHEMA_VERSION, 1);
        assert_eq!(
            j["windowList"][0],
            serde_json::json!({
                "pid": 10, "folder": "alpha", "path": "/w/alpha", "gates": 1, "runs": 2, "control": true,
                "mission": { "plan": "colony-local-models", "done": 5, "total": 7, "next": "l5 \u{2014} Colony bar widget" },
                "launches": [
                    { "tab": "run:3", "kind": "run", "label": "#3 colony-local-models", "state": "gate" },
                    { "tab": "term:2", "kind": "chat", "label": "claude", "state": "running" }
                ]
            })
        );
        // A window from before status v2 (an older Colony still running): counts, no panel data.
        assert_eq!(j["windowList"][1], serde_json::json!({ "pid": 11, "folder": null, "path": null, "gates": 0, "runs": 0, "control": false, "mission": null, "launches": [] }));
    }

    /// Status files are plain files: what reaches the bar is capped, flattened to one line and
    /// limited to known kinds, states and tab ids.
    #[test]
    fn bar_json_cleans_and_caps_what_a_status_file_says() {
        let mut a = st(2, 10, Some("/w/a\nb"), 0, 1);
        a.mission = Some(Mission { plan: "p\u{1b}[31mlan".into(), done: 9, total: 3, next: Some("x".repeat(500)) });
        a.launches = (0..20).map(|i| LaunchRow { tab: format!("run:{i}"), kind: "run".into(), label: "<b>bold</b>\r\nnext".into(), state: "running".into() }).collect();
        a.launches.insert(0, LaunchRow { tab: "run:1; rm -rf ~".into(), kind: "run".into(), label: "bad tab".into(), state: "running".into() });
        a.launches.insert(0, LaunchRow { tab: "run:9".into(), kind: "shell".into(), label: "bad kind".into(), state: "running".into() });
        a.launches.insert(0, LaunchRow { tab: "run:8".into(), kind: "run".into(), label: "bad state".into(), state: "ended".into() });
        let j = bar_json(&[a]);
        let w = &j["windowList"][0];
        assert_eq!(w["folder"], "a b");
        assert_eq!(w["mission"]["plan"], "p [31mlan");
        assert_eq!(w["mission"]["done"], 3, "done never exceeds total");
        assert_eq!(w["mission"]["next"].as_str().unwrap().chars().count(), MAX_NEXT);
        let launches = w["launches"].as_array().unwrap();
        assert_eq!(launches.len(), MAX_LAUNCHES);
        assert_eq!(launches[0]["tab"], "run:0");
        assert_eq!(launches[0]["label"], "<b>bold</b> next", "one line; the panel shows it as plain text");
        // At most MAX_WINDOWS windows are listed; the counts still cover all of them.
        let many: Vec<Status> = (1..=12).map(|p| st(2, p, None, 1, 0)).collect();
        let j = bar_json(&many);
        assert_eq!(j["windowList"].as_array().unwrap().len(), MAX_WINDOWS);
        assert_eq!((j["windows"].as_u64(), j["gates"].as_u64()), (Some(12), Some(12)));
        // A mission without a plan name is no mission.
        assert_eq!(clean_mission(&Mission { plan: " \n ".into(), ..Default::default() }), None);
    }

    /// The payload src/shellstatus.ts sends (`api.shellStatusSet`) deserialises as it is,
    /// with no mission, with a mission whose next to-do is null, and with launches.
    #[test]
    fn the_frontend_payload_parses_as_status_input() {
        let none: StatusInput = serde_json::from_str(r#"{"folder":null,"gates":0,"runs":0,"mission":null,"launches":[]}"#).unwrap();
        assert_eq!(none, StatusInput::default());
        let full: StatusInput = serde_json::from_str(
            r##"{"folder":"/w/a","gates":1,"runs":2,"mission":{"plan":"p","done":0,"total":1,"next":null},
                "launches":[{"tab":"run:3","kind":"run","label":"#3 p","state":"gate"},{"tab":"term:2","kind":"chat","label":"claude","state":"starting"}]}"##,
        )
        .unwrap();
        assert_eq!(full.mission, Some(Mission { plan: "p".into(), done: 0, total: 1, next: None }));
        assert_eq!(full.launches.len(), 2);
        assert_eq!(clean_launches(&full.launches), full.launches);
        // The command takes it under one `status` argument (api.ts: invoke("shell_status_set", { status })).
        let src = include_str!("../../src/api.ts");
        assert!(src.contains(r#"invoke<void>("shell_status_set", { status })"#));
    }

    #[test]
    fn the_bar_panel_focus_flag_is_parsed_and_checked() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(focus_request(args(&["/w/a"])), None);
        assert_eq!(focus_request(args(&["--inbox"])), None);
        assert_eq!(focus_request(args(&["--focus-tab=run:3", "--window=42"])), Some(Ok(("run:3".into(), Some(42)))));
        assert_eq!(focus_request(args(&["--focus-tab=term:1"])), Some(Ok(("term:1".into(), None))));
        assert!(matches!(focus_request(args(&["--focus-tab=run:3;id"])), Some(Err(_))));
        assert!(matches!(focus_request(args(&["--focus-tab=mission"])), Some(Err(_))));
        assert!(matches!(focus_request(args(&["--focus-tab=run:3", "--window=0"])), Some(Err(_))));
        assert!(matches!(focus_request(args(&["--focus-tab=run:3", "--window=../x"])), Some(Err(_))));
        // A window's own control socket, beside its status file.
        assert_eq!(focus_socket(Some(Path::new("/run/user/1000/colony")), Some(42)), Some(PathBuf::from("/run/user/1000/colony/42/control.sock")));
        assert_eq!(focus_socket(None, Some(42)), None);
    }

    /// `colony --focus-tab=… --window=<pid>` talks to that window's control socket, and the
    /// window's status says it answers only while the socket is there.
    #[test]
    fn a_focus_reaches_the_windows_control_socket() {
        let base = tmp("control");
        let me = std::process::id();
        let dir = base.join(me.to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let mut s = st(2, me, Some("/w/a"), 0, 1);
        s.control = true;
        std::fs::write(dir.join("status.json"), serde_json::to_string(&s).unwrap()).unwrap();
        assert!(!live_statuses(&base)[0].control, "no socket yet");
        let listener = std::os::unix::net::UnixListener::bind(dir.join(CONTROL_SOCKET)).unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let s2 = seen.clone();
        crate::instance::serve(listener, move |_, view, tab| {
            s2.lock().unwrap().push((view, tab));
            true
        });
        assert!(live_statuses(&base)[0].control);
        let path = focus_socket(Some(&base), Some(me)).unwrap();
        assert!(crate::instance::send(&path, crate::instance::FOCUS_TAB, Some("run:3")).unwrap());
        assert_eq!(*seen.lock().unwrap(), vec![(Some("focus-tab".to_string()), Some("run:3".to_string()))]);
        // A status v1 file never claims control, socket or not.
        let mut old = s.clone();
        old.v = 1;
        std::fs::write(dir.join("status.json"), serde_json::to_string(&old).unwrap()).unwrap();
        assert!(!live_statuses(&base)[0].control);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn live_statuses_skip_dead_pids_and_foreign_files() {
        let base = tmp("status");
        let me = std::process::id();
        std::fs::create_dir_all(base.join(me.to_string())).unwrap();
        // A v1 file (an older Colony) still parses: the new fields take their defaults.
        std::fs::write(base.join(me.to_string()).join("status.json"), format!(r#"{{"v":1,"pid":{me},"gates":1,"runs":0}}"#)).unwrap();
        // A pid that is not running (pid_max is far below this) and a non-pid entry.
        std::fs::create_dir_all(base.join("2147483000")).unwrap();
        std::fs::write(base.join("2147483000/status.json"), r#"{"v":1,"pid":2147483000,"gates":5}"#).unwrap();
        std::fs::create_dir_all(base.join("requests")).unwrap();
        let s = live_statuses(&base);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].gates, 1);
    }

    #[test]
    fn shipped_plugin_manifest_names_its_entry_point() {
        let m: serde_json::Value = serde_json::from_str(PLUGIN_MANIFEST).unwrap();
        assert_eq!(m["id"], PLUGIN_ID);
        assert_eq!(m["schemaVersion"], 1);
        assert_eq!(m["entryPoints"]["barWidget"], "Colony.qml");
        assert!(PLUGIN_QML.contains("\"status\", \"--bar\""));
    }

    /// The panel is in the shape of Omarchy's agents plugin: one entry point that is a `Panel`
    /// owning the bar button and a `KeyboardPanel` (content built on the first open), with a
    /// key catcher (arrows, Enter, Esc).
    #[test]
    fn the_widget_is_a_panel_with_a_keyboard_popup() {
        assert!(PLUGIN_QML.contains("\nPanel {\n"));
        assert!(PLUGIN_QML.contains("ipcTarget: \"missionkit.colony\""));
        assert!(PLUGIN_QML.contains("\n  KeyboardPanel {\n"));
        assert!(PLUGIN_QML.contains("open: root.opened\n"));
        assert!(PLUGIN_QML.contains("content: PanelKeyCatcher {"));
        assert!(PLUGIN_QML.contains("onCloseRequested: root.close()"));
        assert!(PLUGIN_QML.contains("PanelBody {"));
        assert!(PLUGIN_QML.contains("import \"Model.js\" as Model") && PLUGIN_BODY.contains("import \"Model.js\" as Model"));
        assert!(PLUGIN_MODEL.starts_with(".pragma library\n"));
        // Status text is untrusted: every Text in the plugin is plain text.
        for (name, text) in [("Colony.qml", PLUGIN_QML), ("PanelBody.qml", PLUGIN_BODY)] {
            let texts = text.matches("Text {").count();
            assert!(texts > 0);
            assert_eq!(text.matches("textFormat: Text.PlainText").count(), texts, "{name}: a Text without PlainText");
        }
    }

    /// The operator's rule for the row under the cursor: only its 1px border colour changes.
    /// No side accent bar, no inset highlight, no tinted fill.
    #[test]
    fn the_cursor_row_is_marked_by_its_border_colour_only() {
        let choice = &PLUGIN_BODY[PLUGIN_BODY.find("component Choice: Rectangle {").expect("Choice")..];
        assert!(choice.contains("color: \"transparent\""));
        assert!(choice.contains("border.width: 1\n"));
        assert!(choice.contains("border.color: hot ? body.foreground"));
        assert_eq!(choice.matches("color: \"transparent\"").count(), 1);
        for text in [PLUGIN_QML, PLUGIN_BODY] {
            for banned in ["border-left", "leftBorder", "accentBar", "inset", "hoverFill", "selectedFill", "Style.hoverFillFor", "Style.selectedFillFor", "Button {"] {
                assert!(!text.contains(banned), "{banned} in the panel");
            }
            // No fill that follows the cursor (`border.color: hot ? …` is the one allowed binding).
            assert!(!text.lines().any(|l| l.trim_start().starts_with("color:") && l.contains("hot")), "a fill follows the cursor");
        }
    }

    /// The `d` / `cx` / `cy` attributes of an SVG, in order.
    fn shape_attrs(svg: &str) -> Vec<String> {
        let mut out = Vec::new();
        for key in [" d=\"", " cx=\"", " cy=\""] {
            let mut rest = svg;
            while let Some(i) = rest.find(key) {
                rest = &rest[i + key.len()..];
                let end = rest.find('"').unwrap();
                out.push(format!("{}{}", key.trim(), &rest[..end]));
                rest = &rest[end..];
            }
        }
        out
    }

    #[test]
    fn the_bar_widget_shows_the_colony_mark_tinted_with_the_bar_colours() {
        // Not the robot (nf-md-robot U+F06A9, the surrogate pair QML spells it with).
        for robot in ["\\uDB81\\uDEA9", "\u{f06a9}", "f06a9"] {
            assert!(!PLUGIN_QML.contains(robot), "robot glyph {robot} still in Colony.qml");
            assert!(!menu_block("colony").contains(robot), "robot glyph {robot} still in the menu");
        }
        // The mark, as an Image beside the QML, tinted by MultiEffect with foreground / urgent.
        assert!(PLUGIN_QML.contains("Qt.resolvedUrl(\"colony-icon.svg\")"));
        assert!(PLUGIN_QML.contains("import QtQuick.Effects"));
        assert!(PLUGIN_QML.contains("colorizationColor: root.tint"));
        assert!(PLUGIN_QML.contains("readonly property color tint: root.gates > 0 ? root.urgent : root.foreground"));
        assert!(PLUGIN_QML.contains("readonly property color urgent: root.bar ? root.bar.urgent : Commons.Color.urgent"));
        // White, so the tint is the bar colour itself.
        assert!(PLUGIN_ICON.contains("stroke=\"#FFFFFF\"") && !PLUGIN_ICON.contains("#E6E6E6"));
        // The bar cut keeps the brand mark's planet, ring and moon (only the highlight arc goes).
        let brand = shape_attrs(include_str!("../../assets/brand/colony-icon.svg"));
        let bar = shape_attrs(PLUGIN_ICON);
        assert_eq!(bar.len(), 4, "{bar:?}");
        for a in &bar {
            assert!(brand.contains(a), "{a} is not in assets/brand/colony-icon.svg");
        }
        // The menu takes a glyph only: the ringed planet for Colony and Open Colony.
        let menu: serde_json::Value = serde_json::from_str(&strip_jsonc(&menu_with_block(None, "colony").unwrap())).unwrap();
        assert_eq!(menu["colony"]["icon"], "\u{e22e}");
        assert_eq!(menu["colony.open"]["icon"], "\u{e22e}");
    }

    #[test]
    fn an_install_from_before_the_icon_still_removes_cleanly() {
        let home = tmp("old-install");
        let dir = plugin_dir(&home);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("manifest.json"), PLUGIN_MANIFEST).unwrap();
        std::fs::write(dir.join("Colony.qml"), "// 1.0.0").unwrap();
        let report = apply(&remove_plan(&home), |_| Ok(String::new()));
        assert!(report.iter().all(|l| !l.starts_with("failed")), "{report:?}");
        assert!(report.iter().any(|l| l.starts_with("already gone:") && l.ends_with("colony-icon.svg")), "{report:?}");
        assert!(!dir.exists());
    }
}
