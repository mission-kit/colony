//! The event log of a driver run: one local file per run with the NDJSON lines the engine
//! printed, between a `colony_start` record (what started the run) and a `colony_end` record
//! (how it ended). It is there to explain a run afterwards: the events can carry agent text,
//! so the file is private (0600 in a 0700 folder) and Colony sends it nowhere.
//!
//! - Folder: `<data dir>/runs` (engine.rs `data_dir`; Linux: `~/.local/share/colony/runs`).
//! - Size: agent lines stop at `AGENT_BYTES` (a `colony_cut` record says so), the driver's own
//!   lines (ticks, gates, `run_end`) at `MAX_BYTES`. The run itself is never held back.
//! - Retention: the newest `KEEP` files, none older than `KEEP_DAYS`, checked at each start.
//! - A write error stops the log, never the run; the caller shows it once.

use std::fs::{DirBuilder, File, OpenOptions, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::review::now_iso;

/// Largest file. Under the editor's 10 MB read limit (workspace.rs), so the run view opens it.
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// Agent lines are kept up to here; the rest is for the driver's own lines.
const AGENT_BYTES: usize = 7 * 1024 * 1024;
/// Kept free for the `colony_end` record (its reason is clipped to `MAX_REASON` characters).
const END_BYTES: usize = 8 * 1024;
const MAX_REASON: usize = 1000;
const KEEP: usize = 20;
const KEEP_DAYS: u64 = 30;
/// A free-text gate answer shorter than this is left in the lines: replacing a short word
/// everywhere would make the log unreadable.
const MIN_HIDDEN: usize = 6;
const HIDDEN: &str = "[free-text answer not stored]";

/// The control that started the run (the page sends it with `agent_start`).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Origin {
    /// Start in the Run plan dialog.
    RunPlan,
    /// Run plan in another folder.
    RunElsewhere,
    /// Start in the Run queue dialog.
    RunQueue,
    /// Relaunch with resolution: the queue again, with the operator's note.
    QueueRelaunch,
    /// The page named none.
    Unspecified,
}

pub struct RunLog {
    path: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    /// None once the end record is written or a write failed.
    file: Option<File>,
    written: usize,
    cut: bool,
    dropped: u64,
    hidden: Vec<String>,
    /// The last stop Colony asked for.
    requested: Option<&'static str>,
    /// `run_end.reason`, when the engine sent one.
    reason: Option<String>,
}

/// `<UTC time>-<colony pid>-<run id>.ndjson`.
pub fn file_name(run_id: u32) -> String {
    let ts: String = now_iso().chars().filter(|c| !matches!(c, '-' | ':')).collect();
    format!("{ts}-{}-{run_id}.ndjson", std::process::id())
}

fn is_log_name(name: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let Some(parts) = name.strip_suffix(".ndjson").map(|n| n.split('-').collect::<Vec<_>>()) else { return false };
    let [ts, pid, id] = parts[..] else { return false };
    ts.len() == 16 && ts.as_bytes()[8] == b'T' && ts.ends_with('Z') && digits(&ts[..8]) && digits(&ts[9..15]) && digits(pid) && digits(id)
}

/// Create the folder (0700) or take the existing one, never through a symlink.
fn private_dir(dir: &Path) -> Result<PathBuf, String> {
    let err = |e: std::io::Error| format!("{}: {e}", dir.display());
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    match DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => return Err(err(e)),
        _ => {}
    }
    let meta = std::fs::symlink_metadata(dir).map_err(err)?;
    if !meta.is_dir() {
        return Err(format!("{} is not a folder (a symlink is refused)", dir.display()));
    }
    if meta.permissions().mode() & 0o777 != 0o700 {
        std::fs::set_permissions(dir, Permissions::from_mode(0o700)).map_err(err)?;
    }
    dir.canonicalize().map_err(err)
}

/// Remove the logs past the retention, leaving room for one more. Only regular files with a
/// log's name are touched; `live` ones never.
fn prune(dir: &Path, live: &[PathBuf], now: SystemTime) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut logs: Vec<(SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| is_log_name(&e.file_name().to_string_lossy()))
        .filter_map(|e| {
            let meta = std::fs::symlink_metadata(e.path()).ok().filter(|m| m.is_file())?;
            Some((meta.modified().ok()?, e.path()))
        })
        .collect();
    logs.sort_by(|a, b| b.cmp(a));
    let oldest = now.checked_sub(Duration::from_secs(KEEP_DAYS * 86_400));
    for (i, (at, path)) in logs.iter().enumerate() {
        if (i + 1 >= KEEP || oldest.is_some_and(|o| *at < o)) && !live.contains(path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl RunLog {
    /// Prune the folder, then create this run's file and write the start record (`start`: the
    /// fields after `type` and `ts`).
    pub fn create(dir: &Path, name: &str, live: &[PathBuf], start: Value) -> Result<RunLog, String> {
        let dir = private_dir(dir)?;
        prune(&dir, live, SystemTime::now());
        let path = dir.join(name);
        // create_new is O_CREAT|O_EXCL: an existing file or a planted symlink is an error.
        let file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut inner = Inner { file: Some(file), written: 0, cut: false, dropped: 0, hidden: Vec::new(), requested: None, reason: None };
        inner.record("colony_start", start).map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(RunLog { path, inner: Mutex::new(inner) })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Store one stdout line of the engine. The first write error is returned, once.
    pub fn line(&self, line: &str) -> Option<String> {
        let mut inner = self.inner.lock().ok()?;
        let r = inner.line(line);
        self.failed(r)
    }

    /// Keep a free-text gate answer out of the lines that follow (the engine and the agent
    /// echo it). Call before the answer is sent.
    pub fn hide(&self, answer: &str) {
        let answer = answer.trim();
        if answer.chars().count() < MIN_HIDDEN {
            return;
        }
        if let (Ok(mut inner), Ok(quoted)) = (self.inner.lock(), serde_json::to_string(answer)) {
            inner.hidden.push(quoted[1..quoted.len() - 1].to_string());
        }
    }

    /// Colony asked the run to stop (the last request wins).
    pub fn request(&self, how: &'static str) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.requested = Some(how);
        }
    }

    /// Write the end record and close the file; later calls do nothing.
    pub fn end(&self, exit_code: Option<i32>, signal: Option<i32>) -> Option<String> {
        let mut inner = self.inner.lock().ok()?;
        let end = json!({ "exitCode": exit_code, "signal": signal, "requested": inner.requested, "runEnd": inner.reason, "droppedLines": inner.dropped });
        let r = if inner.file.is_some() { inner.record("colony_end", end) } else { Ok(()) };
        inner.file = None;
        self.failed(r)
    }

    pub fn closed(&self) -> bool {
        self.inner.lock().map(|i| i.file.is_none()).unwrap_or(true)
    }

    fn failed(&self, r: std::io::Result<()>) -> Option<String> {
        r.err().map(|e| format!("{}: {e}", self.path.display()))
    }
}

impl Inner {
    fn line(&mut self, line: &str) -> std::io::Result<()> {
        if self.file.is_none() {
            return Ok(());
        }
        let mut text = line.to_string();
        for h in &self.hidden {
            text = text.replace(h.as_str(), HIDDEN);
        }
        let size = text.len() + 1;
        if self.cut || self.written + size > AGENT_BYTES || text.contains("\"run_end\"") {
            #[derive(Deserialize)]
            struct Head {
                #[serde(rename = "type")]
                kind: String,
                reason: Option<Value>,
            }
            let head = serde_json::from_str::<Head>(&text).ok();
            let kind = head.as_ref().map_or("", |h| h.kind.as_str());
            if kind == "run_end" {
                let reason = head.as_ref().and_then(|h| h.reason.as_ref()?.as_str());
                self.reason = Some(reason.unwrap_or_default().chars().take(MAX_REASON).collect());
            }
            let agent = matches!(kind, "" | "agent_event" | "agent_text" | "model_loading");
            if self.written + size > if agent { AGENT_BYTES } else { MAX_BYTES - END_BYTES } || (agent && self.cut) {
                self.dropped += 1;
                if self.cut {
                    return Ok(());
                }
                self.cut = true;
                return self.record("colony_cut", json!({ "note": "size limit reached: agent lines are not stored from here on; ticks, gates and the run's end are, while they fit" }));
            }
        }
        text.push('\n');
        self.write(&text)
    }

    fn record(&mut self, kind: &str, fields: Value) -> std::io::Result<()> {
        let mut rec = json!({ "type": kind, "ts": now_iso() });
        if let (Some(rec), Value::Object(fields)) = (rec.as_object_mut(), fields) {
            rec.extend(fields);
        }
        self.write(&format!("{rec}\n"))
    }

    fn write(&mut self, text: &str) -> std::io::Result<()> {
        let Some(file) = self.file.as_mut() else { return Ok(()) };
        if let Err(e) = file.write_all(text.as_bytes()) {
            self.file = None;
            return Err(e);
        }
        self.written += text.len();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn scratch(tag: &str) -> PathBuf {
        let tmp = std::env::temp_dir().join(format!("colony-runlog-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        tmp.canonicalize().unwrap()
    }

    fn records(p: &Path) -> Vec<Value> {
        std::fs::read_to_string(p).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn private_file_with_start_lines_and_end() {
        let tmp = scratch("basic");
        let dir = tmp.join("colony/runs");
        let name = file_name(3);
        assert!(is_log_name(&name), "{name}");
        let log = RunLog::create(&dir, &name, &[], json!({ "startedBy": Origin::QueueRelaunch, "run": 3 })).unwrap();
        assert_eq!((mode(&dir), mode(log.path())), (0o700, 0o600));
        let line = r#"{"v":1,"type":"tick_start","tick":1}"#;
        assert_eq!(log.line(line), None);
        assert_eq!(log.line("not json"), None);
        assert_eq!(log.line(r#"{"v":1,"type":"run_end","reason":"plan exhausted"}"#), None);
        log.request("stop-after-tick");
        assert!(!log.closed());
        assert_eq!(log.end(Some(0), None), None);
        assert!(log.closed());
        // A second end (the app closes while the run ends) and a late line write nothing.
        assert_eq!((log.end(None, Some(9)), log.line(line)), (None, None));
        let text = std::fs::read_to_string(log.path()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!((lines.len(), lines[1], lines[2]), (5, line, "not json"), "lines are kept as received");
        let (start, end): (Value, Value) = (serde_json::from_str(lines[0]).unwrap(), serde_json::from_str(lines[4]).unwrap());
        assert_eq!((start["type"].as_str(), start["startedBy"].as_str()), (Some("colony_start"), Some("queue-relaunch")));
        assert_eq!((end["type"].as_str(), end["exitCode"].as_i64(), end["requested"].as_str(), end["runEnd"].as_str()), (Some("colony_end"), Some(0), Some("stop-after-tick"), Some("plan exhausted")));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_killed_run_has_a_signal_and_no_run_end() {
        let tmp = scratch("killed");
        let log = RunLog::create(&tmp.join("runs"), &file_name(1), &[], json!({ "startedBy": Origin::RunPlan })).unwrap();
        log.request("kill");
        log.end(None, Some(15));
        let end = records(log.path()).pop().unwrap();
        assert_eq!((&end["exitCode"], end["signal"].as_i64(), end["requested"].as_str(), &end["runEnd"]), (&Value::Null, Some(15), Some("kill"), &Value::Null));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn symlinks_are_refused_and_an_open_folder_is_closed() {
        let tmp = scratch("links");
        let (dir, name) = (tmp.join("runs"), file_name(1));
        std::fs::create_dir(tmp.join("elsewhere")).unwrap();
        symlink(tmp.join("elsewhere"), &dir).unwrap();
        assert!(RunLog::create(&dir, &name, &[], json!({})).is_err(), "folder symlink");
        assert_eq!(std::fs::read_dir(tmp.join("elsewhere")).unwrap().count(), 0);
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, Permissions::from_mode(0o755)).unwrap();
        std::fs::write(tmp.join("target"), "keep").unwrap();
        symlink(tmp.join("target"), dir.join(&name)).unwrap();
        assert!(RunLog::create(&dir, &name, &[], json!({})).is_err(), "file symlink");
        symlink(tmp.join("missing"), dir.join(file_name(2))).unwrap();
        assert!(RunLog::create(&dir, &file_name(2), &[], json!({})).is_err(), "dangling symlink");
        assert_eq!(std::fs::read_to_string(tmp.join("target")).unwrap(), "keep");
        assert!(!tmp.join("missing").exists());
        assert_eq!(mode(&dir), 0o700);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn the_size_limit_cuts_agent_lines_and_keeps_the_driver_ones() {
        let tmp = scratch("limit");
        let log = RunLog::create(&tmp.join("runs"), &file_name(1), &[], json!({})).unwrap();
        let agent = json!({ "type": "agent_event", "event": { "text": "x".repeat(1024 * 1024) } }).to_string();
        for _ in 0..10 {
            assert_eq!(log.line(&agent), None);
        }
        // A small agent line after the cut is dropped too: no gap without a mark.
        log.line(r#"{"type":"agent_text","text":"late"}"#);
        log.line(r#"{"type":"tick_end","tick":1}"#);
        // Driver lines have a limit as well; the end record still fits.
        let long = json!({ "type": "log", "message": "y".repeat(600 * 1024) }).to_string();
        for _ in 0..5 {
            assert_eq!(log.line(&long), None);
        }
        log.line(&json!({ "type": "run_end", "reason": "z".repeat(MAX_BYTES) }).to_string());
        assert_eq!(log.end(Some(0), None), None);
        assert!(std::fs::metadata(log.path()).unwrap().len() <= MAX_BYTES as u64);
        let recs = records(log.path());
        let count = |k: &str| recs.iter().filter(|r| r["type"] == k).count();
        assert_eq!((count("agent_event"), count("agent_text"), count("colony_cut"), count("tick_end"), count("log"), count("run_end")), (6, 0, 1, 1, 3, 0));
        let end = recs.last().unwrap();
        assert_eq!((end["droppedLines"].as_u64(), end["runEnd"].as_str().map(str::len)), (Some(4 + 1 + 2 + 1), Some(MAX_REASON)));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn retention_keeps_the_newest_and_only_touches_logs() {
        let tmp = scratch("keep");
        let dir = tmp.join("runs");
        std::fs::create_dir(&dir).unwrap();
        let now = SystemTime::now();
        let put = |name: &str, days: u64| {
            let p = dir.join(name);
            let f = File::create(&p).unwrap();
            f.set_modified(now - Duration::from_secs(days * 86_400 + 60)).unwrap();
            p
        };
        let logs: Vec<PathBuf> = (0..25).map(|i| put(&format!("202612{:02}T000000Z-7-1.ndjson", 28 - i), i)).collect();
        let expired = put("20261101T000000Z-7-2.ndjson", KEEP_DAYS + 1);
        let expired_live = put("20261101T000000Z-7-3.ndjson", KEEP_DAYS + 1);
        let other = put("notes.ndjson", 90);
        symlink(&other, dir.join("20261101T000000Z-7-4.ndjson")).unwrap();
        let log = RunLog::create(&dir, &file_name(9), &[expired_live.clone()], json!({})).unwrap();
        assert!(log.path().exists() && logs[..KEEP - 1].iter().all(|p| p.exists()));
        assert!(logs[KEEP - 1..].iter().all(|p| !p.exists()) && !expired.exists());
        assert!(expired_live.exists() && other.exists() && dir.join("20261101T000000Z-7-4.ndjson").symlink_metadata().is_ok());
        for bad in ["a.ndjson", "20261101T000000Z-7.ndjson", "20261101T000000Z-7-x.ndjson", "20261101T000000Z-7-1.ndjson.bak", "20261101 000000Z-7-1.ndjson"] {
            assert!(!is_log_name(bad), "{bad}");
        }
        // Age alone removes a file too.
        prune(&dir, &[], now + Duration::from_secs((KEEP_DAYS + 40) * 86_400));
        assert!(!logs[0].exists() && !expired_live.exists() && other.exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn free_text_answers_are_not_stored() {
        let tmp = scratch("answers");
        let log = RunLog::create(&tmp.join("runs"), &file_name(1), &[], json!({})).unwrap();
        log.hide("  use \"tok-12345\" é ");
        log.hide("yes");
        let answer = "use \"tok-12345\" é";
        log.line(&json!({ "type": "tick_end", "replies": [{ "askId": "a", "reply": answer, "label": null, "line": format!("HITL_REPLY: a | operator reply other | {answer}") }], "note": "yes" }).to_string());
        log.end(Some(0), None);
        let text = std::fs::read_to_string(log.path()).unwrap();
        assert!(!text.contains("tok-12345") && text.contains("\"askId\":\"a\"") && text.contains("\"yes\""), "{text}");
        assert_eq!(records(log.path())[1]["replies"][0]["reply"], HIDDEN);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_write_error_is_reported_once() {
        // /dev/full accepts the open and fails every write with ENOSPC.
        let file = OpenOptions::new().write(true).open("/dev/full").unwrap();
        let inner = Inner { file: Some(file), written: 0, cut: false, dropped: 0, hidden: Vec::new(), requested: None, reason: None };
        let log = RunLog { path: "/dev/full".into(), inner: Mutex::new(inner) };
        assert!(log.line("{}").is_some_and(|e| e.starts_with("/dev/full: ")));
        assert_eq!((log.line("{}"), log.end(Some(0), None)), (None, None));
    }
}
