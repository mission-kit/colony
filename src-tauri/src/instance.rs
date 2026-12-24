//! Single instance (Linux, any Unix): a second `colony [folder]` asks the running
//! window over a Unix socket in `$XDG_RUNTIME_DIR` and exits when that window takes
//! the request, so the desktop entry, `omarchy-launch-or-focus` and a terminal
//! `colony` focus the window that is already open instead of stacking a new one.
//!
//! The running window takes every request with no folder or with an existing absolute
//! directory, and raises itself. A folder other than the open one is handed to the
//! window's frontend (`instance_subscribe`), which opens it the way `Open folder` does,
//! unsaved-file question included: when you cancel that question the window keeps its
//! folder, and the second process has already exited. A request that arrives before the
//! frontend subscribes waits in `Inbox` and is opened right after the startup folder.
//!
//! One socket per binary and `COLONY_ENGINE` (a dev build or another engine never
//! hands its folder to the wrong window). Skipped under `COLONY_SMOKE` (unless
//! `COLONY_SMOKE_SOCKET=1`), with
//! `--new-instance`, or without `$XDG_RUNTIME_DIR`. Any socket error starts a new
//! window: single instance fails open, never leaves the user with nothing.

#[cfg(unix)]
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg(unix)]
const PROTOCOL: u32 = 1;
/// Longest request line read from the socket.
#[cfg(unix)]
const MAX_LINE: u64 = 8192;
#[cfg(unix)]
const TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(unix)]
#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct Request {
    v: u32,
    folder: Option<String>,
    /// `inbox` or `open-folder` (`colony --inbox`, `colony --open-folder`); a window
    /// from before this field ignores it and still raises itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    view: Option<String>,
    /// With view `focus-tab` (the omarchy-shell bar panel): the center tab to show, `run:<n>`
    /// or `term:<n>`. A window from before this field ignores it and only raises itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tab: Option<String>,
}

/// The views a launch may ask the running window to show. `colony://play` is the one link
/// Colony accepts (deeplink.rs): it travels this socket like any other view, with no payload.
/// `--run-plan` and `--run-queue` (the omarchy-shell bar panel) only open the Run plan dialog
/// or the Run queue lightbox: nothing starts until Start is pressed there.
pub const VIEWS: &[(&str, &str)] = &[
    ("--inbox", "inbox"),
    ("--open-folder", "open-folder"),
    (crate::deeplink::PLAY_URL, "play"),
    ("--run-plan", "run-plan"),
    ("--run-queue", "run-queue"),
];

/// The view that carries a tab to focus (`Request::tab`); not a command-line flag of its own.
pub const FOCUS_TAB: &str = "focus-tab";

/// A center tab id the bar may ask for: `run:<n>` (an agent run) or `term:<n>` (a terminal tab).
pub fn valid_tab(tab: &str) -> bool {
    let Some((kind, n)) = tab.split_once(':') else { return false };
    matches!(kind, "run" | "term") && !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit())
}

/// The view the command line asks for (`--inbox` / `--open-folder`), if any.
pub fn view_arg<I: IntoIterator<Item = String>>(args: I) -> Option<String> {
    let args: Vec<String> = args.into_iter().collect();
    VIEWS.iter().find(|(flag, _)| args.iter().any(|a| a == flag)).map(|(_, v)| v.to_string())
}

#[cfg(unix)]
#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct Reply {
    handled: bool,
}

#[cfg(unix)]
pub enum Claim {
    /// No other window: this process owns the socket and serves it.
    Primary(UnixListener, PathBuf),
    /// The running window took the request: exit without opening a window.
    Forwarded,
    /// Start a window of our own (declined, skipped, or a socket error).
    Standalone,
}

/// The socket for this binary and engine, or `None` when single instance is off.
pub fn socket_path() -> Option<PathBuf> {
    if smoke_skips_socket(std::env::var("COLONY_SMOKE").ok().as_deref(), std::env::var("COLONY_SMOKE_SOCKET").ok().as_deref()) {
        return None;
    }
    if skips_socket(std::env::args().skip(1)) {
        return None;
    }
    let runtime = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").filter(|s| !s.is_empty())?);
    if !runtime.is_absolute() || !runtime.is_dir() {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let engine = std::env::var("COLONY_ENGINE").unwrap_or_default();
    Some(runtime.join(format!("colony-{}.sock", instance_key(&exe, &engine))))
}

/// A smoke run (`COLONY_SMOKE`) has no socket, so it never takes a request meant for another
/// window, unless `COLONY_SMOKE_SOCKET=1` asks for it: the `colony://play` smoke drives a second
/// launch into the smoke window (run it with a scratch `XDG_RUNTIME_DIR`).
pub fn smoke_skips_socket(smoke: Option<&str>, smoke_socket: Option<&str>) -> bool {
    smoke.is_some_and(|s| !s.is_empty()) && smoke_socket != Some("1")
}

/// `--new-instance` (`colony --new-instance`, File → New window): a window of its own, which
/// neither asks the running window nor takes its socket.
pub fn skips_socket<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().any(|a| a == crate::newwindow::NEW_INSTANCE)
}

/// Stable short key for (binary, engine).
fn instance_key(exe: &Path, engine: &str) -> String {
    let mut h = Sha256::new();
    h.update(exe.as_os_str().as_encoded_bytes());
    h.update([0]);
    h.update(engine.as_bytes());
    h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// What the running window does with a request.
#[cfg(unix)]
#[derive(Debug, PartialEq)]
pub enum Route {
    /// No folder, or the folder already open: raise the window.
    Raise,
    /// Another folder: raise the window and open that folder there.
    Open(PathBuf),
}

/// Route a request: no folder or the open one raises, another folder opens there.
#[cfg(unix)]
pub fn route(requested: Option<&Path>, open: Option<&Path>) -> Route {
    match requested {
        None => Route::Raise,
        Some(f) if open == Some(f) => Route::Raise,
        Some(f) => Route::Open(f.to_path_buf()),
    }
}

/// Folders forwarded by later launches, and the frontend channels that open them.
#[derive(Default)]
pub struct Inbox {
    inner: std::sync::Mutex<InboxInner>,
}

#[derive(Default)]
struct InboxInner {
    pending: Vec<InstanceEvent>,
    subs: Vec<tauri::ipc::Channel<InstanceEvent>>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InstanceEvent {
    /// `colony <folder>` from another process: open this folder in this window.
    Open { folder: String },
    /// `colony --inbox` / `colony --open-folder`: show that view.
    Show { view: String },
    /// `colony --focus-tab=<tab>` (the bar panel): show that center tab, if it is still open.
    Focus { tab: String },
}

impl Inbox {
    /// Deliver to the live subscribers, or keep it until the frontend subscribes.
    pub fn push(&self, folder: PathBuf) {
        self.send(InstanceEvent::Open { folder: folder.display().to_string() });
    }

    /// Ask the frontend to show a view (only the names in `VIEWS`).
    pub fn show(&self, view: &str) {
        if VIEWS.iter().any(|(_, v)| *v == view) {
            self.send(InstanceEvent::Show { view: view.to_string() });
        }
    }

    /// Ask the frontend to show a center tab (only `run:<n>` / `term:<n>`).
    pub fn focus(&self, tab: &str) {
        if valid_tab(tab) {
            self.send(InstanceEvent::Focus { tab: tab.to_string() });
        }
    }

    fn send(&self, ev: InstanceEvent) {
        let Ok(mut i) = self.inner.lock() else { return };
        i.subs.retain(|c| c.send(ev.clone()).is_ok());
        if i.subs.is_empty() {
            i.pending.push(ev);
        }
    }

    /// Subscribe a frontend channel; it first gets every folder that waited.
    pub fn subscribe(&self, ch: tauri::ipc::Channel<InstanceEvent>) -> Result<(), String> {
        let mut i = self.inner.lock().map_err(|_| "instance lock poisoned")?;
        for ev in std::mem::take(&mut i.pending) {
            ch.send(ev).map_err(|e| e.to_string())?;
        }
        i.subs.push(ch);
        Ok(())
    }
}

/// Ask a running window at `path`, else become the primary there.
#[cfg(unix)]
pub fn claim_at(path: &Path, folder: Option<&str>, view: Option<&str>) -> Claim {
    match UnixStream::connect(path) {
        Ok(stream) => match ask(stream, folder, view, None) {
            Ok(true) => Claim::Forwarded,
            Ok(false) => Claim::Standalone,
            Err(e) => {
                eprintln!("colony: running window did not answer ({e}); opening a new one");
                Claim::Standalone
            }
        },
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {
            // Nobody listens: a stale socket from a crashed window, or none at all.
            if e.kind() == std::io::ErrorKind::ConnectionRefused {
                let _ = std::fs::remove_file(path);
            }
            match UnixListener::bind(path) {
                Ok(l) => Claim::Primary(l, path.to_path_buf()),
                // Lost a race with another starting window: run on our own.
                Err(_) => Claim::Standalone,
            }
        }
        Err(_) => Claim::Standalone,
    }
}

/// Send one request to the window listening at `path` (never starts a window): whether it
/// took it. The bar panel's `colony --focus-tab=` goes through here.
#[cfg(unix)]
pub fn send(path: &Path, view: &str, tab: Option<&str>) -> std::io::Result<bool> {
    ask(UnixStream::connect(path)?, None, Some(view), tab)
}

/// No Unix socket here, so no window can be asked.
#[cfg(not(unix))]
pub fn send(_path: &Path, _view: &str, _tab: Option<&str>) -> std::io::Result<bool> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "single instance is not supported on this platform"))
}

#[cfg(unix)]
fn ask(mut stream: UnixStream, folder: Option<&str>, view: Option<&str>, tab: Option<&str>) -> std::io::Result<bool> {
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    let req = Request { v: PROTOCOL, folder: folder.map(str::to_string), view: view.map(str::to_string), tab: tab.map(str::to_string) };
    let mut line = serde_json::to_string(&req).map_err(std::io::Error::other)?;
    line.push('\n');
    stream.write_all(line.as_bytes())?;
    let mut reply = String::new();
    BufReader::new(stream.take(MAX_LINE)).read_line(&mut reply)?;
    let reply: Reply = serde_json::from_str(reply.trim()).map_err(std::io::Error::other)?;
    Ok(reply.handled)
}

/// Serve requests on a background thread; `handle(folder, view, tab)` routes, raises and answers.
#[cfg(unix)]
pub fn serve<F>(listener: UnixListener, handle: F)
where
    F: Fn(Option<PathBuf>, Option<String>, Option<String>) -> bool + Send + 'static,
{
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = answer(stream, &handle);
        }
    });
}

#[cfg(unix)]
fn answer<F: Fn(Option<PathBuf>, Option<String>, Option<String>) -> bool>(stream: UnixStream, handle: &F) -> std::io::Result<()> {
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    let mut line = String::new();
    BufReader::new((&stream).take(MAX_LINE)).read_line(&mut line)?;
    let handled = match serde_json::from_str::<Request>(line.trim()) {
        Ok(req) if req.v == PROTOCOL => match req.folder.map(PathBuf::from) {
            // The client sends a canonical directory; anything else is declined, so the
            // client opens its own window and reports the bad folder there.
            Some(f) if !f.is_absolute() || !f.is_dir() => false,
            folder => handle(folder, req.view, req.tab),
        },
        _ => false,
    };
    let mut out = serde_json::to_string(&Reply { handled }).map_err(std::io::Error::other)?;
    out.push('\n');
    (&stream).write_all(out.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn sock(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("colony-instance-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("i.sock")
    }

    #[test]
    fn a_smoke_run_has_no_socket_unless_it_asks_for_one() {
        assert!(!smoke_skips_socket(None, None));
        assert!(!smoke_skips_socket(Some(""), None));
        assert!(smoke_skips_socket(Some("/tmp/smoke.log"), None));
        assert!(smoke_skips_socket(Some("/tmp/smoke.log"), Some("0")));
        assert!(smoke_skips_socket(Some("/tmp/smoke.log"), Some("yes")));
        assert!(!smoke_skips_socket(Some("/tmp/smoke.log"), Some("1")));
        assert!(!smoke_skips_socket(None, Some("1")));
    }

    #[test]
    fn routes_no_folder_or_the_open_one_to_raise_and_others_to_open() {
        let open = Path::new("/w/a");
        assert_eq!(route(None, Some(open)), Route::Raise);
        assert_eq!(route(None, None), Route::Raise);
        assert_eq!(route(Some(open), Some(open)), Route::Raise);
        assert_eq!(route(Some(Path::new("/w/b")), Some(open)), Route::Open(PathBuf::from("/w/b")));
        assert_eq!(route(Some(open), None), Route::Open(PathBuf::from("/w/a")));
    }

    #[test]
    fn key_depends_on_binary_and_engine() {
        let a = instance_key(Path::new("/opt/colony"), "");
        assert_eq!(a.len(), 16);
        assert_eq!(a, instance_key(Path::new("/opt/colony"), ""));
        assert_ne!(a, instance_key(Path::new("/opt/colony"), "/home/u/agent-kit-dev"));
        assert_ne!(a, instance_key(Path::new("/home/u/target/release/colony"), ""));
    }

    #[test]
    fn every_existing_folder_is_forwarded() {
        let path = sock("forward");
        let dir = path.parent().unwrap().to_path_buf();
        let (open, other) = (dir.join("open"), dir.join("other"));
        std::fs::create_dir_all(&open).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let Claim::Primary(listener, _) = claim_at(&path, None, None) else { panic!("first claim must be primary") };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let o = open.clone();
        serve(listener, move |f, _view, _tab| {
            s.lock().unwrap().push(route(f.as_deref(), Some(&o)));
            true
        });
        assert!(matches!(claim_at(&path, None, None), Claim::Forwarded));
        assert!(matches!(claim_at(&path, Some(open.to_str().unwrap()), None), Claim::Forwarded));
        assert!(matches!(claim_at(&path, Some(other.to_str().unwrap()), None), Claim::Forwarded));
        // Not a directory (gone, or a file): declined before `handle`, the client opens its own window.
        assert!(matches!(claim_at(&path, Some(dir.join("missing").to_str().unwrap()), None), Claim::Standalone));
        assert!(matches!(claim_at(&path, Some(path.to_str().unwrap()), None), Claim::Standalone));
        let seen = std::mem::take(&mut *seen.lock().unwrap());
        assert_eq!(seen, vec![Route::Raise, Route::Raise, Route::Open(other)]);
    }

    #[test]
    fn a_view_rides_along_and_old_requests_still_parse() {
        assert_eq!(view_arg(["colony".to_string(), "--inbox".to_string()]), Some("inbox".into()));
        assert_eq!(view_arg(["--open-folder".to_string()]), Some("open-folder".into()));
        assert_eq!(view_arg(["--new-instance".to_string()]), None);
        let path = sock("view");
        let Claim::Primary(listener, _) = claim_at(&path, None, None) else { panic!("primary") };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        serve(listener, move |_, v, _| {
            s.lock().unwrap().push(v);
            true
        });
        assert!(matches!(claim_at(&path, None, Some("inbox")), Claim::Forwarded));
        // A launcher from before `view` existed sends no such field.
        let mut c = UnixStream::connect(&path).unwrap();
        c.write_all(b"{\"v\":1,\"folder\":null}\n").unwrap();
        let mut r = String::new();
        BufReader::new(c).read_line(&mut r).unwrap();
        assert_eq!(serde_json::from_str::<Reply>(r.trim()).unwrap(), Reply { handled: true });
        assert_eq!(*seen.lock().unwrap(), vec![Some("inbox".to_string()), None]);
    }

    #[test]
    fn colony_play_reaches_a_running_window_as_a_view_and_nothing_else_does() {
        assert_eq!(view_arg(["colony://play".to_string()]), Some("play".into()));
        for bad in ["colony://play?x=1", "colony://play/", "colony://Play", "colony:play", "play"] {
            assert_eq!(view_arg([bad.to_string()]), None, "{bad}");
        }
        let path = sock("play");
        let Claim::Primary(listener, _) = claim_at(&path, None, None) else { panic!("primary") };
        let inbox = Arc::new(Inbox::default());
        let seen = inbox.clone();
        serve(listener, move |_, view, _| {
            if let Some(v) = view {
                seen.show(&v);
            }
            true
        });
        assert!(matches!(claim_at(&path, None, Some("play")), Claim::Forwarded));
        // The socket is local, but the window still only shows the views it knows.
        assert!(matches!(claim_at(&path, None, Some("colony://play?x=1")), Claim::Forwarded));
        assert_eq!(inbox.inner.lock().unwrap().pending, vec![InstanceEvent::Show { view: "play".into() }]);
    }

    /// The bar panel's commands: Run plan and Run queue travel as views and only reach the
    /// window as `Show` (the frontend opens the dialog there); a focus carries a checked tab.
    #[test]
    fn bar_panel_commands_reach_the_window_as_views_and_a_checked_tab() {
        assert_eq!(view_arg(["--run-plan".to_string()]), Some("run-plan".into()));
        assert_eq!(view_arg(["--run-queue".to_string()]), Some("run-queue".into()));
        assert_eq!(view_arg(["--run-plan-all".to_string()]), None);
        for ok in ["run:1", "term:12", "run:123456789"] {
            assert!(valid_tab(ok), "{ok}");
        }
        for bad in ["", "run:", "run:x", "run:-1", "term:1:2", "view:mission", "run:1234567890", "RUN:1", "term: 1", "run:1\n"] {
            assert!(!valid_tab(bad), "{bad}");
        }
        let path = sock("bar");
        let Claim::Primary(listener, _) = claim_at(&path, None, None) else { panic!("primary") };
        let inbox = Arc::new(Inbox::default());
        let seen = inbox.clone();
        let raw = Arc::new(Mutex::new(Vec::new()));
        let r = raw.clone();
        serve(listener, move |_, view, tab| {
            r.lock().unwrap().push((view.clone(), tab.clone()));
            match (view.as_deref(), tab.as_deref()) {
                (Some(FOCUS_TAB), Some(t)) => seen.focus(t),
                (Some(v), _) => seen.show(v),
                _ => {}
            }
            true
        });
        assert!(matches!(claim_at(&path, None, Some("run-plan")), Claim::Forwarded));
        assert!(matches!(claim_at(&path, None, Some("run-queue")), Claim::Forwarded));
        assert!(send(&path, FOCUS_TAB, Some("run:3")).unwrap());
        assert!(send(&path, FOCUS_TAB, Some("term:7")).unwrap());
        // Taken (the window raises itself), but a tab id it does not know reaches nobody.
        assert!(send(&path, FOCUS_TAB, Some("run:3; rm -rf ~")).unwrap());
        assert!(send(&path, "run-plan-now", None).unwrap());
        assert_eq!(
            inbox.inner.lock().unwrap().pending,
            vec![
                InstanceEvent::Show { view: "run-plan".into() },
                InstanceEvent::Show { view: "run-queue".into() },
                InstanceEvent::Focus { tab: "run:3".into() },
                InstanceEvent::Focus { tab: "term:7".into() },
            ]
        );
        assert_eq!(raw.lock().unwrap()[2], (Some("focus-tab".to_string()), Some("run:3".to_string())));
        // A request without `tab` (an older launcher) still parses, and `tab` is omitted when unset.
        assert!(!serde_json::to_string(&Request { v: 1, folder: None, view: Some("inbox".into()), tab: None }).unwrap().contains("tab"));
    }

    /// `send` never starts anything: no listener is an error for the caller to report.
    #[test]
    fn send_to_a_missing_socket_fails_instead_of_opening_a_window() {
        let path = sock("absent");
        assert!(send(&path, FOCUS_TAB, Some("run:1")).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn relative_or_bad_requests_are_declined() {
        let path = sock("bad");
        let Claim::Primary(listener, _) = claim_at(&path, None, None) else { panic!("primary") };
        serve(listener, |_, _, _| true);
        assert!(matches!(claim_at(&path, Some("relative/dir"), None), Claim::Standalone));
        let mut s = UnixStream::connect(&path).unwrap();
        s.write_all(b"{\"v\":99,\"folder\":null}\n").unwrap();
        let mut r = String::new();
        BufReader::new(s).read_line(&mut r).unwrap();
        assert_eq!(serde_json::from_str::<Reply>(r.trim()).unwrap(), Reply { handled: false });
    }

    /// A socket file with nobody listening, as a crashed window leaves it. Bound but never
    /// `listen()`ed: binding and dropping a `UnixListener` is not enough under the parallel
    /// test runner, because a test that spawns a process forks while the listener is open,
    /// and the child keeps a live copy of the listening fd until it execs. A connect in
    /// that window succeeds and then gets ECONNRESET, so the claim fails open instead of
    /// replacing the socket. A socket that never listens refuses every connect, copied or not.
    fn stale_socket(path: &Path) {
        use std::os::unix::ffi::OsStrExt;
        let bytes = path.as_os_str().as_bytes();
        // SAFETY: plain socket(2) / bind(2) / close(2) on a zeroed sockaddr_un whose
        // sun_path is filled from `bytes` (checked shorter than the field).
        unsafe {
            let mut addr: libc::sockaddr_un = std::mem::zeroed();
            assert!(bytes.len() < addr.sun_path.len(), "socket path too long");
            addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
            for (d, s) in addr.sun_path.iter_mut().zip(bytes) {
                *d = *s as libc::c_char;
            }
            let fd = libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
            assert!(fd >= 0, "socket: {}", std::io::Error::last_os_error());
            let len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
            let rc = libc::bind(fd, &addr as *const libc::sockaddr_un as *const libc::sockaddr, len);
            let err = std::io::Error::last_os_error();
            libc::close(fd);
            assert_eq!(rc, 0, "bind: {err}");
        }
    }

    #[test]
    fn stale_socket_is_replaced() {
        let path = sock("stale");
        stale_socket(&path);
        assert!(path.exists());
        assert_eq!(UnixStream::connect(&path).unwrap_err().kind(), std::io::ErrorKind::ConnectionRefused);
        assert!(matches!(claim_at(&path, None, None), Claim::Primary(..)));
    }

    #[test]
    fn silent_primary_fails_open() {
        let path = sock("silent");
        // Bound but never accepting: the client times out and opens its own window.
        let _l = UnixListener::bind(&path).unwrap();
        let t = std::time::Instant::now();
        assert!(matches!(claim_at(&path, None, None), Claim::Standalone));
        assert!(t.elapsed() < Duration::from_secs(5));
    }
}
