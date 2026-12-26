// scripts/check-signoff.sh, the CI check of the Signed-off-by line, on a throwaway repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-signoff.sh", import.meta.url));

function repo(t) {
  const cwd = mkdtempSync(join(tmpdir(), "colony-signoff-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], { cwd, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (message, ...args) => {
    git("commit", "-q", "--allow-empty", "-m", message, ...args);
    return git("rev-parse", "HEAD");
  };
  const check = (...args) => spawnSync("sh", [script, ...args], { cwd, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  return { git, commit, check };
}

test("signed commits pass, and history before the base is not read", (t) => {
  const { commit, check } = repo(t);
  const base = commit("old: unsigned");
  commit("feat: one", "-s");
  commit("feat: written by one person, submitted by another\n\nSigned-off-by: Grace Hopper <grace@example.com>");
  const r = check(base);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ok: 2 commits signed off/);
});

test("each commit without a valid line is listed", (t) => {
  const { commit, check } = repo(t);
  const base = commit("base");
  commit("feat: signed", "-s");
  commit("fix: unsigned");
  commit("fix: no address\n\nSigned-off-by: Ada");
  commit("docs: only quoted\n\nThe body asks for a Signed-off-by: Ada <ada@example.com> line.\n\nMore text.");
  const r = check(base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /fix: unsigned/);
  assert.match(r.stdout, /fix: no address/);
  assert.match(r.stdout, /docs: only quoted/);
  assert.doesNotMatch(r.stdout, /feat: signed/);
  assert.match(r.stdout, /3 of 4 commits/);
});

test("a merge commit needs no line, the commits it brings do", (t) => {
  const { git, commit, check } = repo(t);
  const base = commit("base");
  git("checkout", "-q", "-b", "topic");
  commit("feat: topic", "-s");
  git("checkout", "-q", "main");
  commit("feat: main", "-s");
  git("merge", "-q", "--no-ff", "-m", "Merge topic", "topic");
  assert.equal(check(base).status, 0);
});

test("a missing base is an error, not a pass", (t) => {
  const { commit, check } = repo(t);
  commit("base");
  assert.equal(check("0000000000000000000000000000000000000001").status, 2);
  assert.equal(check().status, 2);
});
