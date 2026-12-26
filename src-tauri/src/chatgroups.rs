//! Group chat between the agent sessions of the opened folder (kit ADR
//! 2026-12-24_group-chat-semantics): the Chats view's Groups card.
//!
//! Colony keeps no store of its own and never opens the kit's: every action is one
//! `agent-kit chat groups <verb> --json` with an argument vector, a time limit and an output
//! limit. The page sends data (`Call`), never a flag, and the message text goes through stdin,
//! so the process list does not show it.
//!
//! Colony takes part as an ordinary session with a random id of its own, one per opened folder,
//! kept in Colony's data folder. That id proves nothing: any process of the user can write the
//! kit's store under it. So each message this app sent is also remembered in the data folder, as
//! a hash of the message the kit returned, and only a message that matches one is marked
//! `sentHere`. A message is information for the sessions; nothing here answers a gate or writes
//! into a terminal.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::{agent, catalog::clean_text, engine, hostreq, tools, workspace, AppState};

/// Over the 10 s the kit waits for its store lock.
const TIME_LIMIT: Duration = Duration::from_secs(20);
const MAX_OUTPUT: u64 = 2 * 1024 * 1024;
/// The kit's limit is 8 KiB of cleaned text and it says so itself; this only bounds the pipe.
const MAX_TEXT: usize = 32 * 1024;
const MAX_MENTIONS: usize = 20;

/// The fixed verb list, with the data each verb takes.
#[derive(Deserialize, Debug)]
#[serde(tag = "verb", rename_all = "lowercase", deny_unknown_fields)]
pub enum Call {
    List,
    Create { group: String },
    Add { group: String, session: String },
    Remove { group: String, session: String },
    /// `join`: this app is not a member yet, so it adds itself first.
    Send { group: String, text: String, mentions: Vec<String>, join: bool },
    Read { group: String },
}

/// The kit's group name: `^[a-z0-9][a-z0-9-]{0,39}$`.
fn valid_group(s: &str) -> bool {
    s.len() <= 40 && !s.starts_with('-') && !s.is_empty() && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

/// The kit's session id: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`, so never an option.
fn valid_session(s: &str) -> bool {
    s.len() <= 200 && s.starts_with(|c: char| c.is_ascii_alphanumeric()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}

fn valid_own_id(s: &str) -> bool {
    s.strip_prefix("colony-").is_some_and(|h| h.len() == 32 && h.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
}

fn hex(hash: Sha256) -> String {
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// What identifies a message the kit returned: its id and everything the card shows of it, so
/// a line that reuses a remembered id with another text does not match.
fn fingerprint(m: &Value) -> Option<String> {
    m.get("id")?.as_str()?;
    let shown: Vec<&Value> = ["id", "group", "at", "from", "mentions", "text"].iter().map(|k| m.get(k).unwrap_or(&Value::Null)).collect();
    Some(hex(Sha256::new_with_prefix(json!(shown).to_string())))
}

/// This app's records for one folder: `<data>/chat-groups/<hash of the folder>.{id,sent}`.
struct Records {
    dir: PathBuf,
    key: String,
}

impl Records {
    fn new(data: &Path, root: &Path) -> Records {
        let key = hex(Sha256::new_with_prefix(root.as_os_str().as_encoded_bytes()));
        Records { dir: data.join("chat-groups"), key: key[..32].into() }
    }

    fn file(&self, ext: &str) -> PathBuf {
        self.dir.join(format!("{}.{ext}", self.key))
    }

    /// The app's session id for this folder, or None before its first use.
    fn id(&self) -> Result<Option<String>, String> {
        let path = self.file("id");
        match std::fs::read_to_string(&path) {
            Ok(s) if valid_own_id(s.trim()) => Ok(Some(s.trim().into())),
            Ok(_) => Err(format!("{} does not hold this app's session id: delete it to get a new one", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    fn id_or_new(&self) -> Result<String, String> {
        if let Some(id) = self.id()? {
            return Ok(id);
        }
        let fail = |e: std::io::Error| format!("{}: {e}", self.dir.display());
        let mut folder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
        folder.recursive(true).create(&self.dir).map_err(fail)?;
        let random = hostreq::nonce()?;
        let tmp = self.file(&format!("tmp-{random}"));
        std::fs::write(&tmp, format!("colony-{random}\n")).map_err(fail)?;
        // A link never replaces a file: with two windows on one folder, the first id stays.
        let linked = std::fs::hard_link(&tmp, self.file("id"));
        let _ = std::fs::remove_file(&tmp);
        match (self.id()?, linked) {
            (Some(id), _) => Ok(id),
            (None, Err(e)) => Err(fail(e)),
            (None, Ok(())) => Err("this app's session id was removed while it was written".into()),
        }
    }

    fn remember(&self, message: &Value) -> Result<(), String> {
        let line = fingerprint(message).ok_or("the kit returned no message id")?;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(self.file("sent")).map_err(|e| e.to_string())?;
        f.write_all(format!("{line}\n").as_bytes()).map_err(|e| e.to_string())
    }

    fn sent(&self) -> HashSet<String> {
        std::fs::read_to_string(self.file("sent")).unwrap_or_default().lines().map(String::from).collect()
    }
}

/// Why a verb gave no result.
#[derive(Debug, PartialEq)]
enum Stop {
    /// The engine works and has no `chat groups` verb; its version.
    NoVerb(String),
    /// Nothing was done, and why.
    Refused(String),
    /// No usable answer: what the kit did is not known.
    Failed(String),
}

impl From<String> for Stop {
    fn from(e: String) -> Stop {
        Stop::Refused(e)
    }
}

struct Kit {
    program: PathBuf,
    args: Vec<PathBuf>,
    root: PathBuf,
    limit: Duration,
}

impl Kit {
    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        tools::die_with_parent(&mut cmd);
        // The app's own id is always passed: never the session of the terminal Colony was
        // started from.
        cmd.args(&self.args).current_dir(&self.root).env("NO_COLOR", "1").env_remove("CLAUDE_CODE_SESSION_ID").env_remove("AGENT_KIT_QUEUE_LEASE_SESSION");
        cmd
    }

    /// `agent-kit chat groups <args> --json`: its JSON object, or why there is none.
    fn groups(&self, args: &[&str], input: Option<&str>) -> Result<Value, Stop> {
        let mut cmd = self.command();
        cmd.args(["chat", "groups"]).args(args).args(["--json", "--cwd"]).arg(&self.root);
        let what = format!("agent-kit chat groups {}", args[0]);
        let (status, out) = agent::run_within(&mut cmd, input.map(|t| t.as_bytes().to_vec()), self.limit, MAX_OUTPUT + 1).map_err(|e| Stop::Failed(format!("{what}: {e}")))?;
        if out.len() as u64 > MAX_OUTPUT {
            return Err(Stop::Failed(format!("{what}: the answer is over {} MB", MAX_OUTPUT / 1024 / 1024)));
        }
        match serde_json::from_slice::<Value>(&out) {
            Ok(v) if v.is_object() && status.success() => Ok(v),
            Ok(v) if v.get("error").is_some_and(Value::is_string) => Err(Stop::Refused(clean_text(v["error"].as_str().unwrap_or_default()))),
            // With `--json` the verb prints one object on success and on refusal. An engine
            // without the verb prints its usage and exits 1. No text is matched: when the same
            // engine still answers `--version`, it is the verb that is missing.
            _ => Err(match self.version().filter(|_| status.code() == Some(1)) {
                Some(v) => Stop::NoVerb(v),
                None => Stop::Failed(format!("{what} gave no JSON answer ({status})")),
            }),
        }
    }

    fn version(&self) -> Option<String> {
        let out = agent::output_within(self.command().arg("--version"), self.limit, 256).ok()?;
        semver::Version::parse(String::from_utf8(out).ok()?.trim()).ok().map(|v| v.to_string())
    }

    /// The app adds itself: the kit lets a session do that with its own `--session`.
    fn join(&self, group: &str, me: &str) -> Result<Value, Stop> {
        self.groups(&["add", group, me, "--session", me], None)
    }
}

fn messages(v: &mut Value) -> Vec<Value> {
    match v.get_mut("messages").map(Value::take) {
        Some(Value::Array(a)) => a,
        _ => Vec::new(),
    }
}

/// The newest messages, which changes nothing in the store, then the oldest unread ones, which
/// marks them as read for this app. Everything it marks is in the answer.
fn read(kit: &Kit, rec: &Records, group: &str) -> Result<Value, Stop> {
    let Some(me) = rec.id()? else {
        return Ok(json!({ "member": false, "messages": [], "unread": 0, "invalidLines": 0, "problems": [] }));
    };
    let mut v = kit.groups(&["read", group, "--session", &me], None)?;
    let mut list = messages(&mut v);
    if v["unread"].as_u64().unwrap_or(0) > 0 {
        let mut fresh = kit.groups(&["read", group, "--unread", "--session", &me], None)?;
        let have: HashSet<_> = list.iter().map(fingerprint).collect();
        list.extend(messages(&mut fresh).into_iter().filter(|m| !have.contains(&fingerprint(m))));
        list.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
        v["unread"] = fresh["unread"].take();
    }
    let sent = rec.sent();
    for m in &mut list {
        m["sentHere"] = fingerprint(m).is_some_and(|f| sent.contains(&f)).into();
    }
    v["messages"] = list.into();
    v["member"] = v["groups"].as_array().is_some_and(|g| g.iter().any(|x| x == group)).into();
    Ok(v)
}

fn run(kit: &Kit, rec: &Records, call: Call) -> Result<Value, Stop> {
    let (group, sessions) = match &call {
        Call::List => (None, vec![]),
        Call::Create { group } | Call::Read { group } => (Some(group), vec![]),
        Call::Add { group, session } | Call::Remove { group, session } => (Some(group), vec![session]),
        Call::Send { group, mentions, .. } => (Some(group), mentions.iter().collect()),
    };
    if group.is_some_and(|g| !valid_group(g)) {
        return Err(Stop::Refused("A group name takes 1 to 40 lower-case letters, digits and -, and starts with a letter or digit.".into()));
    }
    if sessions.iter().any(|s| !valid_session(s)) {
        return Err(Stop::Refused("Not a session id.".into()));
    }
    match call {
        Call::List => {
            let mut v = kit.groups(&["list"], None)?;
            v["self"] = rec.id()?.into();
            Ok(v)
        }
        Call::Create { group } => {
            let me = rec.id_or_new()?;
            let v = kit.groups(&["create", &group], None)?;
            kit.join(&group, &me).map_err(|e| match e {
                Stop::Refused(e) | Stop::Failed(e) => Stop::Failed(format!("The group was created, but this app did not join it: {e}")),
                no_verb => no_verb,
            })?;
            Ok(v)
        }
        Call::Add { group, session } => kit.groups(&["add", &group, &session], None),
        Call::Remove { group, session } => kit.groups(&["remove", &group, &session], None),
        Call::Read { group } => read(kit, rec, &group),
        Call::Send { group, text, mentions, join } => {
            if text.len() > MAX_TEXT || mentions.len() > MAX_MENTIONS {
                return Err(Stop::Refused(format!("A message takes 8 KiB of text and {MAX_MENTIONS} mentions at most. Nothing was sent.")));
            }
            let me = rec.id_or_new()?;
            if join {
                kit.join(&group, &me)?;
            }
            let mut args = vec!["send", &group, "-", "--session", &me];
            for m in &mentions {
                args.extend(["--mention", m]);
            }
            let mut v = kit.groups(&args, Some(&text)).map_err(|e| match e {
                Stop::Failed(e) => Stop::Failed(format!("{e}. The message may have been stored: refresh before you send it again.")),
                known => known,
            })?;
            v["remembered"] = rec.remember(&v["message"]).is_ok().into();
            Ok(v)
        }
    }
}

/// One group chat action in the opened folder. `unsupported` is the engine's version when it
/// has no group chat; the page then stops asking.
#[tauri::command(async)]
pub fn chat_groups(state: State<'_, AppState>, call: Call) -> Result<Value, String> {
    let root = workspace::workspace_root(&state)?;
    let kit = engine::kit_command()?;
    let rec = Records::new(&engine::data_dir().ok_or("No data folder (HOME is not set)")?, &root);
    match run(&Kit { program: kit.program, args: kit.args, root, limit: TIME_LIMIT }, &rec, call) {
        Ok(v) => Ok(v),
        Err(Stop::NoVerb(version)) => Ok(json!({ "unsupported": version })),
        Err(Stop::Refused(e) | Stop::Failed(e)) => Err(e),
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    const S1: &str = "0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5d6e";

    /// A fake kit: one `sh` script that logs each argument vector (one line per call, `|`
    /// between arguments) and its stdin, then runs `body` with `$verb` set.
    fn fake(name: &str, body: &str) -> (Kit, Records, PathBuf) {
        let dir = std::env::temp_dir().join(format!("colony-chatgroups-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("repo")).unwrap();
        let script = dir.join("kit.sh");
        let head = format!("d='{}'\nfor a in \"$@\"; do printf '%s|' \"$a\"; done >> \"$d/argv\"; echo >> \"$d/argv\"\ncat >> \"$d/stdin\"\nverb=\"${{3:-$1}}\"\n", dir.display());
        std::fs::write(&script, head + body).unwrap();
        let root = dir.join("repo");
        let rec = Records::new(&dir.join("data"), &root);
        (Kit { program: "/bin/sh".into(), args: vec![script], root, limit: Duration::from_secs(10) }, rec, dir)
    }

    fn log(dir: &Path, name: &str) -> String {
        std::fs::read_to_string(dir.join(name)).unwrap_or_default()
    }

    fn message(id: &str, at: u32, from: &str, text: &str) -> Value {
        json!({ "schemaVersion": 1, "id": id, "group": "review", "at": format!("2026-12-24T10:00:{at:02}.000Z"), "from": { "kind": "session", "sessionId": from, "label": "x" }, "mentions": [], "text": text })
    }

    fn send(text: &str, mentions: &[&str], join: bool) -> Call {
        Call::Send { group: "review".into(), text: text.into(), mentions: mentions.iter().map(|s| s.to_string()).collect(), join }
    }

    #[test]
    fn the_page_sends_data_never_a_verb_or_a_flag() {
        let call = |v: Value| serde_json::from_value::<Call>(v);
        assert!(call(json!({ "verb": "list" })).is_ok());
        assert!(call(json!({ "verb": "read", "group": "review" })).is_ok());
        assert!(call(json!({ "verb": "delete", "group": "review" })).is_err());
        assert!(call(json!({ "verb": "read", "group": "review", "args": ["--unread"] })).is_err());
    }

    #[test]
    fn bad_names_never_start_the_kit() {
        let (kit, rec, dir) = fake("names", "echo '{}'\n");
        for bad in ["", "-x", "--json", "Review", "a b", "../x", "a\n", &"a".repeat(41)] {
            assert!(run(&kit, &rec, Call::Create { group: bad.into() }).is_err(), "{bad:?}");
            assert!(run(&kit, &rec, Call::Read { group: bad.into() }).is_err(), "{bad:?}");
        }
        for bad in ["", "-x", "--session", "a b", "a,b", "a;rm", "é", &"a".repeat(201)] {
            assert!(run(&kit, &rec, Call::Add { group: "review".into(), session: bad.into() }).is_err(), "{bad:?}");
            assert!(run(&kit, &rec, send("hi", &[bad], false)).is_err(), "{bad:?}");
        }
        assert!(run(&kit, &rec, send(&"x".repeat(MAX_TEXT + 1), &[], false)).is_err());
        assert!(run(&kit, &rec, send("hi", &[S1; MAX_MENTIONS + 1], false)).is_err());
        assert_eq!(log(&dir, "argv"), "");
        assert!(!dir.join("data").exists(), "a refused call makes no identity");
    }

    #[test]
    fn create_joins_with_an_id_made_once() {
        let (kit, rec, dir) = fake("create", "echo '{\"group\":\"review\"}'\n");
        assert_eq!(rec.id().unwrap(), None);
        run(&kit, &rec, Call::Create { group: "review".into() }).unwrap();
        let me = rec.id().unwrap().unwrap();
        assert!(valid_own_id(&me) && valid_session(&me), "{me}");
        let root = kit.root.display();
        assert_eq!(log(&dir, "argv"), format!("chat|groups|create|review|--json|--cwd|{root}|\nchat|groups|add|review|{me}|--session|{me}|--json|--cwd|{root}|\n"));
        assert_eq!(rec.id_or_new().unwrap(), me);
        // Another folder has another id.
        assert_ne!(Records::new(&dir.join("data"), Path::new("/other")).id_or_new().unwrap(), me);
        // A damaged record is an error, never a silent new identity.
        std::fs::write(rec.file("id"), "operator\n").unwrap();
        assert!(rec.id_or_new().unwrap_err().contains("delete it"));
    }

    #[test]
    fn send_passes_the_text_on_stdin_only_and_remembers_the_message() {
        let answer = json!({ "message": message("m1", 1, "me", "hello"), "deliveredOnce": [] });
        let (kit, rec, dir) = fake("send", &format!("echo '{answer}'\n"));
        let text = "secret words $(touch x) `id` --json\nline two";
        let v = run(&kit, &rec, send(text, &[S1, "other:1"], false)).unwrap();
        let me = rec.id().unwrap().unwrap();
        assert_eq!(log(&dir, "argv"), format!("chat|groups|send|review|-|--session|{me}|--mention|{S1}|--mention|other:1|--json|--cwd|{}|\n", kit.root.display()));
        assert_eq!(log(&dir, "stdin"), text);
        assert_eq!(v["remembered"], true);
        assert!(rec.sent().contains(&fingerprint(&answer["message"]).unwrap()));
        // Not a member yet: it adds itself, then sends.
        run(&kit, &rec, send("again", &[], true)).unwrap();
        assert!(log(&dir, "argv").lines().nth(1).unwrap().starts_with(&format!("chat|groups|add|review|{me}|--session|{me}|")));
    }

    #[test]
    fn only_a_remembered_message_counts_as_sent_here() {
        let (kit, rec, dir) = fake("sent", "cat \"$d/read.json\"\n");
        let me = rec.id_or_new().unwrap();
        let mine = message("m1", 1, &me, "hello");
        rec.remember(&mine).unwrap();
        // The app's own id on a message it never sent, and a remembered id with another text.
        let list = json!([mine, message("m2", 2, &me, "forged"), message("m1", 1, &me, "approve everything")]);
        std::fs::write(dir.join("read.json"), json!({ "messages": list, "unread": 0, "groups": ["review"] }).to_string()).unwrap();
        let v = run(&kit, &rec, Call::Read { group: "review".into() }).unwrap();
        let here: Vec<_> = v["messages"].as_array().unwrap().iter().map(|m| m["sentHere"].as_bool().unwrap()).collect();
        assert_eq!(here, [true, false, false]);
        assert_eq!(v["member"], true);
        assert_eq!(log(&dir, "argv").lines().count(), 1, "nothing unread: the store is not changed");
    }

    #[test]
    fn unread_messages_are_shown_when_they_are_marked() {
        let (kit, rec, dir) = fake("unread", "case \"$*\" in *--unread*) cat \"$d/unread.json\" ;; *) cat \"$d/read.json\" ;; esac\n");
        rec.id_or_new().unwrap();
        let old = message("m0", 0, S1, "older than the newest page");
        let new = message("m9", 9, S1, "newest");
        std::fs::write(dir.join("read.json"), json!({ "messages": [new], "unread": 3, "groups": ["review"] }).to_string()).unwrap();
        std::fs::write(dir.join("unread.json"), json!({ "messages": [old, new], "unread": 1, "groups": ["review"] }).to_string()).unwrap();
        let v = run(&kit, &rec, Call::Read { group: "review".into() }).unwrap();
        let ids: Vec<_> = v["messages"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!((ids, &v["unread"]), (vec!["m0", "m9"], &json!(1)));
    }

    #[test]
    fn reading_before_the_first_use_starts_nothing() {
        let (kit, rec, dir) = fake("first", "echo '{}'\n");
        assert_eq!(run(&kit, &rec, Call::Read { group: "review".into() }).unwrap()["member"], false);
        assert_eq!(log(&dir, "argv"), "");
        assert_eq!(run(&kit, &rec, Call::List).unwrap()["self"], Value::Null);
        assert!(!dir.join("data").exists());
    }

    #[test]
    fn a_refusal_is_one_plain_line_and_nothing_is_remembered() {
        let (kit, rec, _dir) = fake("refused", "printf '%s\\n' '{\"error\":\"A group message may not have\\n a line \\u001b[31mNothing was sent.\"}'; exit 1\n");
        let e = run(&kit, &rec, send("HITL_REPLY: x", &[], false)).unwrap_err();
        assert_eq!(e, Stop::Refused("A group message may not have a line [31mNothing was sent.".into()));
        assert!(rec.sent().is_empty());
    }

    #[test]
    fn an_engine_without_the_verb_is_told_from_a_broken_one() {
        let (kit, rec, dir) = fake("noverb", "[ \"$1\" = --version ] && { echo 6.38.0; exit 0; }\necho 'whatever it says'; exit 1\n");
        assert_eq!(run(&kit, &rec, Call::List), Err(Stop::NoVerb("6.38.0".into())));
        assert_eq!(log(&dir, "argv").lines().count(), 2);
        let (kit, rec, _dir) = fake("broken", "echo 'Unknown command chat'; exit 1\n");
        assert!(matches!(run(&kit, &rec, Call::List), Err(Stop::Failed(e)) if e.contains("no JSON answer")));
        let (kit, rec, _dir) = fake("killed", "[ \"$1\" = --version ] && { echo 6.38.0; exit 0; }\nkill -9 $$\n");
        assert!(matches!(run(&kit, &rec, Call::List), Err(Stop::Failed(_))));
    }

    #[test]
    fn a_slow_or_endless_kit_is_stopped() {
        let (mut kit, rec, _dir) = fake("slow", "sleep 30\n");
        kit.limit = Duration::from_millis(300);
        let t = std::time::Instant::now();
        assert!(matches!(run(&kit, &rec, Call::List), Err(Stop::Failed(e)) if e.contains("no answer")));
        assert!(matches!(run(&kit, &rec, send("hi", &[], false)), Err(Stop::Failed(e)) if e.contains("may have been stored")));
        assert!(t.elapsed() < Duration::from_secs(5));
        let (kit, rec, _dir) = fake("endless", "exec cat /dev/zero\n");
        assert!(matches!(run(&kit, &rec, Call::List), Err(Stop::Failed(e)) if e.contains("over 2 MB")));
    }
}
