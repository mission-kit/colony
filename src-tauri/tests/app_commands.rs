//! App commands are allowed one by one, for the `main` window only: build.rs declares them and
//! capabilities/app-commands.json grants them. A command missing from either list would be
//! refused at run time only, so these tests compare the lists and say what to add.

use std::collections::BTreeSet;
use std::path::Path;

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, noop_assets, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{WebviewWindow, WebviewWindowBuilder};

const LIB: &str = include_str!("../src/lib.rs");
const BUILD: &str = include_str!("../build.rs");
const CAPABILITY: &str = include_str!("../capabilities/app-commands.json");

/// The comma-separated items of the first list between `open` and `]`, without `//` comments
/// and `#[cfg]` lines.
fn items(src: &str, open: &str) -> Vec<String> {
    let body = src.split_once(open).unwrap_or_else(|| panic!("no `{open}`")).1;
    let lines = body.lines().map(|l| l.split("//").next().unwrap().trim()).filter(|l| !l.starts_with("#["));
    let list = lines.take_while(|l| !l.starts_with(']')).collect::<String>();
    list.split(',').map(|i| i.trim().to_string()).filter(|i| !i.is_empty()).collect()
}

/// `items` as a set; a repeated item fails.
fn set(items: Vec<String>) -> BTreeSet<String> {
    let n = items.len();
    let set: BTreeSet<String> = items.into_iter().collect();
    assert_eq!(set.len(), n, "an item is listed twice: {set:?}");
    set
}

/// The command names `generate_handler!` registers.
fn registered() -> BTreeSet<String> {
    set(items(LIB, "generate_handler![").iter().map(|p| p.rsplit("::").next().unwrap().to_string()).collect())
}

fn permission(command: &str) -> String {
    format!("allow-{}", command.replace('_', "-"))
}

#[test]
fn every_command_is_declared_and_granted() {
    let registered = registered();
    assert!(registered.contains("app_info") && registered.len() > 50, "the parser lost the handler list: {registered:?}");
    let declared = set(items(BUILD, "COMMANDS: &[&str] = &[").iter().map(|c| c.trim_matches('"').to_string()).collect());
    let cap: serde_json::Value = serde_json::from_str(CAPABILITY).unwrap();
    let granted = set(cap["permissions"].as_array().unwrap().iter().map(|p| p.as_str().expect("a plain identifier").to_string()).collect());

    let mut fixes = Vec::new();
    for c in registered.difference(&declared) {
        fixes.push(format!("add \"{c}\" to COMMANDS in src-tauri/build.rs"));
    }
    for c in declared.difference(&registered) {
        fixes.push(format!("remove \"{c}\" from COMMANDS in src-tauri/build.rs: generate_handler! does not register it"));
    }
    let wanted: BTreeSet<String> = registered.iter().map(|c| permission(c)).collect();
    for p in wanted.difference(&granted) {
        fixes.push(format!("add \"{p}\" to src-tauri/capabilities/app-commands.json"));
    }
    for p in granted.difference(&wanted) {
        fixes.push(format!("remove \"{p}\" from src-tauri/capabilities/app-commands.json: no registered command has it"));
    }
    assert!(fixes.is_empty(), "the app command lists differ:\n- {}", fixes.join("\n- "));
}

/// The command name of every `invoke<T>("name"` call in `src`.
fn invoked(file: &Path, src: &str, out: &mut BTreeSet<String>) {
    assert!(!src.contains("invoke as "), "{}: import invoke under its own name, so this test sees the calls", file.display());
    for (at, _) in src.match_indices("invoke") {
        let mut rest = &src[at + "invoke".len()..];
        if rest.starts_with('<') {
            let mut depth = 0;
            let end = rest.find(|c| {
                depth += (c == '<') as i32 - (c == '>') as i32;
                depth == 0
            });
            rest = &rest[end.expect("a closed type argument") + 1..];
        }
        let Some(args) = rest.strip_prefix('(') else { continue };
        let name = args.trim_start().strip_prefix('"').and_then(|a| a.split_once('"'));
        let Some((name, _)) = name else {
            panic!("{}: invoke needs a literal command name: {}", file.display(), args.lines().next().unwrap_or(""))
        };
        out.insert(name.to_string());
    }
}

fn scan(dir: &Path, out: &mut BTreeSet<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            scan(&path, out);
        } else if path.extension().is_some_and(|e| e == "ts") {
            invoked(&path, &std::fs::read_to_string(&path).unwrap(), out);
        }
    }
}

#[test]
fn every_front_end_invoke_is_registered() {
    let mut calls = BTreeSet::new();
    scan(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../src"), &mut calls);
    assert!(calls.contains("app_info") && calls.contains("forge_status"), "the scan lost the calls: {calls:?}");
    let registered = registered();
    let unknown: Vec<_> = calls.difference(&registered).collect();
    assert!(unknown.is_empty(), "src/ invokes commands that generate_handler! (src-tauri/src/lib.rs) does not register: {unknown:?}");
}

fn call(window: &WebviewWindow<MockRuntime>, command: &str, url: &str) -> Result<String, String> {
    let request = InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: url.parse().unwrap(),
        body: InvokeBody::default(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    };
    get_ipc_response(window, request).map(|b| b.deserialize().unwrap()).map_err(|e| e.to_string())
}

/// The ACL this build resolved, on Tauri's own IPC path. The handler is a stub: the real
/// commands take the desktop runtime's handles, and the check runs before the handler.
#[test]
fn only_the_main_window_reaches_the_commands() {
    let app = mock_builder()
        .invoke_handler(|invoke| {
            invoke.resolver.resolve("reached");
            true
        })
        .build(tauri::generate_context!(assets = noop_assets(), test = true))
        .unwrap();
    let window = |label: &str| WebviewWindowBuilder::new(&app, label, Default::default()).build().unwrap();
    let (main, other) = (window("main"), window("other"));
    let local = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };
    for c in registered() {
        assert_eq!(call(&main, &c, local).as_deref(), Ok("reached"), "{c} from the main window");
        assert!(call(&other, &c, local).is_err(), "{c} answers a window other than main");
        assert!(call(&main, &c, "https://oligarchy.missionkit.io").is_err(), "{c} answers the game's frame");
    }
    assert!(call(&main, "not_a_command", local).is_err(), "an undeclared command is refused");
}
