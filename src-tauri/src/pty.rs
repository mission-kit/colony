//! Integrated terminals: one PTY per tab running the user's shell, streamed to xterm.js
//! over a Tauri channel.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use crate::{tools, workspace, AppState};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct PtyRegistry {
    next: AtomicU32,
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
}

impl PtyRegistry {
    /// App exit: each terminal's whole tree. The shell is a session leader (its pid is its
    /// group id); a foreground job runs in a group of its own, so that group goes too.
    pub fn kill_all(&self) {
        let Ok(mut map) = self.sessions.lock() else { return };
        let mut sessions: Vec<Session> = map.drain().map(|(_, s)| s).collect();
        drop(map);
        // Read now from live sessions (an ended one has already left the map): no start time.
        let mut roots: Vec<(i32, Option<u64>)> = Vec::new();
        for s in &sessions {
            roots.extend(s.child.process_id().map(|p| (p as i32, None)));
            #[cfg(unix)]
            roots.extend(s.master.process_group_leader().map(|p| (p, None)));
        }
        roots.sort_unstable();
        roots.dedup();
        crate::proctree::end_trees(&roots, crate::proctree::GRACE, || {
            for s in sessions.iter_mut() {
                let _ = s.child.try_wait();
            }
        });
        for mut s in sessions {
            let _ = s.child.kill();
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<u32> },
}

/// Split `pending` into the longest valid UTF-8 prefix; keep an incomplete trailing
/// sequence for the next read so multibyte characters are never cut in half.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_string();
            pending.clear();
            out
        }
        Err(e) if e.error_len().is_none() => {
            let valid = e.valid_up_to();
            let out = String::from_utf8_lossy(&pending[..valid]).to_string();
            pending.drain(..valid);
            out
        }
        Err(_) => {
            let out = String::from_utf8_lossy(pending).to_string();
            pending.clear();
            out
        }
    }
}

#[tauri::command]
pub fn pty_spawn(
    state: State<'_, AppState>,
    cols: u16,
    rows: u16,
    command: Option<Vec<String>>,
    cwd: Option<String>,
    host_env: Option<bool>,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    // Closing Colony ends each terminal's whole process tree (`kill_all`), which needs process
    // groups: without them no terminal starts.
    if cfg!(not(unix)) {
        return Err("Terminal tabs are not supported on this platform".into());
    }
    // `cwd`: a folder of the workspace (Explorer → Open terminal here); else the root.
    let cwd = match cwd {
        Some(dir) => workspace::jail_dir(&state, &dir)?,
        None => workspace::workspace_root(&state)
            .ok()
            .or_else(|| std::env::var_os("HOME").map(Into::into))
            .unwrap_or_else(|| "/".into()),
    };
    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| format!("openpty failed: {e}"))?;
    // `command`: run this argv instead of the shell (e.g. the user's terminal editor).
    let mut cmd = match command.as_deref() {
        Some([prog, args @ ..]) => {
            let mut c = CommandBuilder::new(prog);
            c.args(args);
            c
        }
        _ => CommandBuilder::new(tools::user_shell()),
    };
    cmd.cwd(&cwd);
    // `host_env`: the program gets the environment it would have outside an AppImage (the
    // terminal file manager: a host TUI must not load the AppImage's bundled libraries).
    if host_env.unwrap_or(false) {
        apply_host_env(&mut cmd);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "colony");
    let child = pair.slave.spawn_command(cmd).map_err(|e| format!("shell failed to start: {e}"))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = state.ptys.next.fetch_add(1, Ordering::SeqCst) + 1;
    state
        .ptys
        .sessions
        .lock()
        .map_err(|_| "pty lock poisoned")?
        .insert(id, Session { master: pair.master, writer, child });

    let sessions = state.ptys.sessions.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::with_capacity(32 * 1024);
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let text = take_utf8(&mut pending);
                    if !text.is_empty() && on_event.send(PtyEvent::Data { data: text }).is_err() {
                        break;
                    }
                }
            }
        }
        let code = sessions
            .lock()
            .ok()
            .and_then(|mut m| m.remove(&id))
            .and_then(|mut s| s.child.wait().ok())
            .map(|st| st.exit_code());
        let _ = on_event.send(PtyEvent::Exit { code });
    });
    Ok(id)
}

/// The AppImage's own environment off a PTY command (appimage.rs); outside an AppImage nothing
/// changes.
fn apply_host_env(cmd: &mut CommandBuilder) {
    #[cfg(target_os = "linux")]
    apply_env_changes(cmd, &crate::appimage::process_host_env_changes());
    #[cfg(not(target_os = "linux"))]
    let _ = cmd;
}

#[cfg(target_os = "linux")]
fn apply_env_changes(cmd: &mut CommandBuilder, changes: &[crate::appimage::EnvChange]) {
    for (name, value) in changes {
        match value {
            Some(value) => cmd.env(name, value),
            None => cmd.env_remove(name),
        }
    }
}

#[tauri::command]
pub fn pty_write(state: State<'_, AppState>, id: u32, data: String) -> Result<(), String> {
    let mut map = state.ptys.sessions.lock().map_err(|_| "pty lock poisoned")?;
    let s = map.get_mut(&id).ok_or("terminal is closed")?;
    s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    s.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, AppState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.ptys.sessions.lock().map_err(|_| "pty lock poisoned")?;
    let s = map.get(&id).ok_or("terminal is closed")?;
    s.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, AppState>, id: u32) -> Result<(), String> {
    let mut map = state.ptys.sessions.lock().map_err(|_| "pty lock poisoned")?;
    if let Some(s) = map.get_mut(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}

/// The shell's current folder (Linux: `/proc/<pid>/cwd`), for the Terminals view; `None`
/// when the session is gone or the platform has no such link. Read-only: nothing is sent to
/// the shell, so a running program is never interrupted.
#[tauri::command]
pub fn pty_cwd(state: State<'_, AppState>, id: u32) -> Option<String> {
    let pid = state.ptys.sessions.lock().ok()?.get(&id)?.child.process_id()?;
    proc_cwd(pid)
}

fn proc_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::{proc_cwd, take_utf8};

    /// A PTY started with the host environment: the AppImage's library entries and its runtime
    /// variables are gone, the host's own entries stay.
    #[cfg(target_os = "linux")]
    #[test]
    fn host_env_drops_the_appimage_entries() {
        use std::ffi::{OsStr, OsString};
        let m = "/tmp/.mount_ColonyXYZ";
        let vars: Vec<(OsString, OsString)> = [("APPDIR", m.to_string()), ("APPIMAGE", "/home/me/Colony.AppImage".into()), ("LD_LIBRARY_PATH", format!("{m}/usr/lib/:{m}/lib64/:/opt/host/lib")), ("PATH", format!("{m}/usr/bin/:/usr/bin")), ("HOME", "/home/me".into())]
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let changes = crate::appimage::host_env_changes(vars, &[std::path::PathBuf::from(m)]);
        let mut cmd = portable_pty::CommandBuilder::new("yazi");
        cmd.env("APPDIR", m);
        cmd.env("APPIMAGE", "/home/me/Colony.AppImage");
        cmd.env("LD_LIBRARY_PATH", format!("{m}/usr/lib/:/opt/host/lib"));
        super::apply_env_changes(&mut cmd, &changes);
        assert_eq!(cmd.get_env("APPDIR"), None);
        assert_eq!(cmd.get_env("APPIMAGE"), None);
        assert_eq!(cmd.get_env("LD_LIBRARY_PATH"), Some(OsStr::new("/opt/host/lib")));
        assert_eq!(cmd.get_env("PATH"), Some(OsStr::new("/usr/bin")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_cwd_reads_own_folder() {
        let me = std::process::id();
        assert_eq!(proc_cwd(me).map(std::path::PathBuf::from), std::env::current_dir().ok());
        assert_eq!(proc_cwd(u32::MAX), None);
    }

    #[test]
    fn keeps_incomplete_multibyte_tail() {
        let bytes = "ação".as_bytes().to_vec();
        let mut pending = bytes[..2].to_vec(); // "a" + first byte of "ç"
        assert_eq!(take_utf8(&mut pending), "a");
        assert_eq!(pending.len(), 1);
        pending.extend_from_slice(&bytes[2..]);
        assert_eq!(take_utf8(&mut pending), "ção");
        assert!(pending.is_empty());
    }
}
