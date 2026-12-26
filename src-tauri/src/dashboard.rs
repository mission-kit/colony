//! Mission Control home: run the kit's unforked dashboard server
//! (`<engine>/dashboard/serve.mjs`, engine.rs) for the opened workspace on a free
//! loopback port, per the embeddable contract (`MISSION_CONTROL_REPO_ROOT`, `PORT`).

use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::{engine, tools, workspace, AppState};

pub struct DashboardServer {
    child: Child,
    port: u16,
    root: PathBuf,
    serve: PathBuf,
    engine: String,
    log: PathBuf,
}

impl DashboardServer {
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Which engine serves it (engine.rs label, `COLONY_DASHBOARD_SERVE` or `unmanaged`).
    pub fn engine(&self) -> &str {
        &self.engine
    }

    /// Whether this server can answer for `root` on the engine Colony resolves now. An install
    /// or a rollback changes that engine under a running server. When no engine resolves, the
    /// running server stays: stopping it would leave the folder with none.
    fn serves(&mut self, root: &Path, wanted: &Result<ServeCommand, String>) -> bool {
        matches!(self.child.try_wait(), Ok(None))
            && self.root == root
            && wanted.as_ref().map_or(true, |(_, serve, engine)| *serve == self.serve && *engine == self.engine)
    }
}

impl Drop for DashboardServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardInfo {
    url: String,
    port: u16,
    serve_path: String,
    log_path: String,
    engine: String,
}

type ServeCommand = (PathBuf, PathBuf, String);

/// Node, `serve.mjs` and an engine label: `COLONY_DASHBOARD_SERVE`, else the engine
/// (engine.rs: `COLONY_ENGINE` or the managed engine), else the unmanaged PATH lookup.
fn serve_command() -> Result<ServeCommand, String> {
    if let Some(p) = std::env::var_os("COLONY_DASHBOARD_SERVE") {
        let p = PathBuf::from(p);
        if !p.is_file() {
            return Err(format!("COLONY_DASHBOARD_SERVE not found: {}", p.display()));
        }
        let node = tools::node_bin().ok_or("node not found on PATH")?;
        return Ok((node, p, "COLONY_DASHBOARD_SERVE".into()));
    }
    if let Some(c) = engine::engine_serve()? {
        return Ok((c.node, c.serve, c.label));
    }
    let serve = unmanaged_serve_script()?;
    let node = tools::node_bin().ok_or("node not found on PATH")?;
    Ok((node, serve, "unmanaged (agent-kit on PATH)".into()))
}

/// Transition fallback: `realpath(agent-kit)/../../dashboard/serve.mjs` (the npm package
/// layout: `<pkg>/dist/cli.js` next to `<pkg>/dashboard/`). A version-manager shim (mise:
/// `shims/agent-kit -> /usr/bin/mise`) is resolved through `mise which agent-kit`; the
/// last fallback is `npm root -g`.
fn unmanaged_serve_script() -> Result<PathBuf, String> {
    let bin = tools::agent_kit_bin().ok_or("No Agent Kit engine: install one from Settings → Engine… (or set COLONY_ENGINE)")?;
    let real = bin.canonicalize().map_err(|e| e.to_string())?;
    if let Some(found) = serve_next_to(&real) {
        return Ok(found);
    }
    if real.file_name().is_some_and(|n| n == "mise") {
        if let Some(found) = command_stdout(&real, &["which", "agent-kit"])
            .and_then(|p| PathBuf::from(p).canonicalize().ok())
            .and_then(|p| serve_next_to(&p))
        {
            return Ok(found);
        }
    }
    if let Some(found) = tools::find_bin("npm", None)
        .and_then(|npm| command_stdout(&npm, &["root", "-g"]))
        .map(|root| PathBuf::from(root).join("@dadado/agent-kit-cli/dashboard/serve.mjs"))
        .filter(|p| p.is_file())
    {
        return Ok(found);
    }
    Err(format!("dashboard/serve.mjs not found next to {}", real.display()))
}

fn serve_next_to(real: &std::path::Path) -> Option<PathBuf> {
    real.ancestors()
        .skip(1)
        .take(3)
        .map(|anc| anc.join("dashboard/serve.mjs"))
        .find(|cand| cand.is_file())
}

/// First line of a short helper command's stdout, or None on any failure.
fn command_stdout(bin: &std::path::Path, args: &[&str]) -> Option<String> {
    let out = Command::new(bin).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
    (!line.is_empty()).then_some(line)
}

fn free_port() -> Result<u16, String> {
    let l = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    Ok(l.local_addr().map_err(|e| e.to_string())?.port())
}

fn log_dir() -> PathBuf {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("colony")
}

fn info(s: &DashboardServer) -> DashboardInfo {
    DashboardInfo {
        url: format!("http://127.0.0.1:{}/", s.port),
        port: s.port,
        serve_path: s.serve.display().to_string(),
        log_path: s.log.display().to_string(),
        engine: s.engine.clone(),
    }
}

#[tauri::command]
pub async fn dashboard_start(state: State<'_, AppState>) -> Result<DashboardInfo, String> {
    let root = workspace::workspace_root(&state)?;
    start_on(&state.dashboard, root, serve_command(), &log_dir()).await
}

/// Reuse the running server, or replace it when it is dead, serves another folder or runs on
/// another engine than `wanted`.
async fn start_on(slot: &Mutex<Option<DashboardServer>>, root: PathBuf, wanted: Result<ServeCommand, String>, dir: &Path) -> Result<DashboardInfo, String> {
    {
        let mut guard = slot.lock().map_err(|_| "dashboard lock poisoned")?;
        if let Some(s) = guard.as_mut() {
            if s.serves(&root, &wanted) {
                return Ok(info(s));
            }
        }
        *guard = None; // drops (kills) the server it replaces
    }
    let (node, serve, engine) = wanted?;
    let port = free_port()?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let log_path = dir.join(format!("dashboard-{port}.log"));
    let log = std::fs::File::create(&log_path).map_err(|e| e.to_string())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(node);
    tools::die_with_parent(&mut cmd);
    let child = cmd
        .arg(&serve)
        .current_dir(&root)
        .env("MISSION_CONTROL_REPO_ROOT", &root)
        .env("PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err))
        .spawn()
        .map_err(|e| format!("dashboard server failed to start: {e}"))?;
    let mut server = DashboardServer { child, port, root, serve, engine, log: log_path.clone() };

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(200)).is_ok() {
            break;
        }
        if let Ok(Some(status)) = server.child.try_wait() {
            let tail = std::fs::read_to_string(&log_path).unwrap_or_default();
            return Err(format!("dashboard server exited ({status}): {}", tail.trim()));
        }
        if Instant::now() > deadline {
            return Err(format!("dashboard server did not listen on {port} within 15 s; log: {}", log_path.display()));
        }
        tokio_sleep(Duration::from_millis(150)).await;
    }
    let out = info(&server);
    *slot.lock().map_err(|_| "dashboard lock poisoned")? = Some(server);
    Ok(out)
}

/// Sleep without blocking an async worker (no direct tokio dependency).
async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

#[tauri::command]
pub fn dashboard_stop(state: State<'_, AppState>) -> Result<(), String> {
    *state.dashboard.lock().map_err(|_| "dashboard lock poisoned")? = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::{Read, Write};

    /// An engine whose server answers with its own version.
    fn engine(dir: &Path, version: &str) -> ServeCommand {
        let serve = dir.join(version).join("serve.mjs");
        fs::create_dir_all(serve.parent().unwrap()).unwrap();
        fs::write(
            &serve,
            format!("import {{ createServer }} from 'node:http';\ncreateServer((_, res) => res.end('engine {version}')).listen(Number(process.env.PORT), '127.0.0.1');\n"),
        )
        .unwrap();
        (tools::node_bin().expect("node on PATH"), serve, format!("managed {version}"))
    }

    fn answer(port: u16) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(s, "GET / HTTP/1.0\r\n\r\n").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out.rsplit("\r\n\r\n").next().unwrap().to_string()
    }

    #[test]
    fn reopening_a_folder_moves_it_to_the_current_engine() {
        let dir = std::env::temp_dir().join(format!("colony-dashboard-test-{}", std::process::id()));
        let (one, two) = (dir.join("one"), dir.join("two"));
        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&two).unwrap();
        let (old, new) = (engine(&dir, "1.0.0"), engine(&dir, "2.0.0"));
        let slot = Mutex::new(None);
        let start = |root: &Path, wanted: Result<ServeCommand, String>| tauri::async_runtime::block_on(start_on(&slot, root.to_path_buf(), wanted, &dir.join("log")));

        let first = start(&one, Ok(old.clone())).unwrap();
        assert_eq!((first.engine.as_str(), answer(first.port).as_str()), ("managed 1.0.0", "engine 1.0.0"));
        // The same folder on the same engine keeps its server.
        let same = start(&one, Ok(old.clone())).unwrap();
        assert_eq!(same.port, first.port);

        // An installed engine takes over when the same folder is reopened; the old server ends.
        let updated = start(&one, Ok(new.clone())).unwrap();
        assert_eq!((updated.engine.as_str(), answer(updated.port).as_str()), ("managed 2.0.0", "engine 2.0.0"));
        assert!(TcpStream::connect(("127.0.0.1", first.port)).is_err());
        // A rollback does the same.
        let back = start(&one, Ok(old.clone())).unwrap();
        assert_eq!(answer(back.port), "engine 1.0.0");

        // With no engine to move to, the folder keeps the server it has; another folder does not get it.
        let kept = start(&one, Err("no engine".into())).unwrap();
        assert_eq!((kept.port, answer(kept.port).as_str()), (back.port, "engine 1.0.0"));
        assert_eq!(start(&two, Err("no engine".into())).err().as_deref(), Some("no engine"));
        assert!(TcpStream::connect(("127.0.0.1", back.port)).is_err());

        drop(slot);
        let _ = fs::remove_dir_all(&dir);
    }
}
