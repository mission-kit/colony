# Standard of care

What this repository does to stay safe and maintainable, stated only as far as it was checked.

Every statement carries one label:

- **Measured**: checked with the command or file named in the reference.
- **Inference**: a conclusion drawn from measured facts, not checked directly.
- **Goal**: not true today; the intended state.

Measurements were taken on 2026-12-24 (UTC) against `main` at `6db3f61` plus the changes that add this document. A value can drift after that date; run the command again to check it.

## Scope

- Measured: one public repository, `mission-kit/colony`, with one long-lived branch, `main`. There is no staging branch (`git branch -r`).
- Measured: the published artifacts are the files of each GitHub Release: two tarballs, a `.deb`, an AppImage with its updater signature, `latest.json`, `install.sh`, `SHA256SUMS` and its signature (`gh api repos/mission-kit/colony/releases/latest`, v0.7.0). Linux x86_64 only.
- Measured: the Agent Kit engine that Colony installs is a release of another repository, with its own signing key ([release.md](release.md#engine-signature)).

## Code review

- Measured: `main` accepts changes only through a pull request; deletion and force-push are blocked, and the ruleset has no bypass actor (ruleset "main", `gh api repos/mission-kit/colony/rulesets/<id>`).
- Measured: the ruleset requires 0 approving reviews and no status check. The `ci` workflow runs on every pull request, but a red run does not block the merge.
- Goal: make the `check` job of `ci.yml` a required check.
- Measured: `ci.yml` runs the token check, the type check, the front-end build, the front-end tests and the Rust tests.
- Inference: code written with an LLM goes through the same pull request and the same CI as any other change; no check distinguishes the author.
- Measured: [CONTRIBUTING.md](../CONTRIBUTING.md) asks for a `Signed-off-by` line on every commit. No CI step checks it, and some commits on `main` do not have it (`git log --format='%(trailers)'`).

## Complexity and non-goals

- Measured: what the app does not do yet is listed in the [README](../README.md#status) ("Not yet") and in [release.md](release.md#not-yet).
- Measured: [PRIVACY.md](../PRIVACY.md) states that Colony collects no telemetry and lists each network call it makes itself, with the source file. The statement was not tested against network traffic.
- Measured: the webview has a content security policy that allows scripts only from the app and frames only from `https://oligarchy.missionkit.io` (`src-tauri/tauri.conf.json`).

## CI security

- Measured: `zizmor --offline --min-severity medium .github/workflows` (zizmor 1.33.1) reports no findings. Before the changes that add this document it reported 1 high (`cache-poisoning`, `release.yml`) and 2 medium (`artipacked`, both workflows).
- Measured: the release job no longer restores the pnpm cache that `ci.yml` writes, and neither workflow keeps the checkout token in the git configuration. `release.yml` runs only on a `v*` tag, so its two changes have not run yet; the next release is their first run.
- Measured: no workflow uses `pull_request_target`, and every action is pinned to a full commit SHA (`git grep` over `.github`).
- Measured: `ci.yml` has `contents: read`. `release.yml` has `contents: write`, which it needs to create the release. The default workflow token of the repository is read-only (`gh api repos/mission-kit/colony/actions/permissions/workflow`).
- Measured: the release job refuses a tag that does not match the three version files and refuses to build without the signing key (`release.yml`).

## Dependencies

- Measured: `pnpm-lock.yaml` and `src-tauri/Cargo.lock` are committed. CI installs the front end with `--frozen-lockfile`; its `cargo test` step does not pass `--locked`.
- Measured: `pnpm audit` reports no known vulnerabilities, after `vite` went from 6.4.4 to 6.4.6 (GHSA-p4f5-76q4-ffq7, critical, and GHSA-8g5g-mxqh-grgj). `vite` is a development dependency.
- Measured: `osv-scanner scan source -L src-tauri/Cargo.lock` found advisories in 12 crates. Five were fixed by a lockfile update: `cookie`, `rustix`, `serde_json`, `tao` and `url`. The rest stay open:

| Crate | Advisory | Where it is used | State |
|-------|----------|------------------|-------|
| `zip` 4.6.1 | RUSTSEC-2026-0367, -0368, -0369, -0429, -0545, -0548 | `tauri-plugin-updater`, on targets other than Linux | Measured: not in the Linux build (`cargo tree --target x86_64-unknown-linux-gnu -i zip` prints nothing). The fix is a major version the plugin has to adopt. |
| `glib` 0.18.5 | RUSTSEC-2024-0429 | GTK 3 and WebKitGTK bindings used by Tauri | Measured: in the Linux build. The fix (0.20) does not fit the GTK 3 bindings Tauri 2 uses. |
| `chrono`, `proc-macro-error`, `zbus_names`, `zvariant`, `zvariant_derive` | RUSTSEC-2026-0543, RUSTSEC-2024-0370, RUSTSEC-2026-0371, -0370, -0372 | transitive (`trash`, GTK macros, D-Bus notifications) | Measured: "unmaintained" notices with no fixed version. |

- Measured: Dependabot alerts are on; Dependabot security updates are off, and there is no Dependabot or Renovate configuration, so version updates are made by hand.
- Goal: scheduled version updates with a waiting period after each upstream release, and no waiting period for security fixes.
- Goal: a dependency audit in CI. There is none today.

## Credentials

Names and locations only.

- Measured: the repository secrets are `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, set on 2026-10-19 (`gh secret list`). They sign the release files and the AppImage update. The public key is pinned in `packaging/install.sh`.
- Measured: the `game-content` environment, which only `v*` tags can use, still holds `COLONY_GAME_DEPLOY_KEY`. Nothing uses it ([release.md](release.md#identity-checklist)).
- Goal: delete that unused secret and the deploy key it belongs to.
- Measured: the release is published with the token GitHub issues for the run. The repository has no deploy keys and its workflows name no personal access token.
- Measured: `.env` files and common key file types are in `.gitignore`, and none is tracked (`git ls-files`).
- Measured: secret scanning and push protection are off (`gh api repos/mission-kit/colony`, `security_and_analysis`).
- Goal: turn both on.
- Goal: a recorded plan for replacing the signing key. A new key needs a new Colony release, because the installer and the app carry the public key.

## Vulnerabilities

- Measured: [SECURITY.md](../SECURITY.md) is the reporting policy, and private vulnerability reporting is on (`gh api repos/mission-kit/colony/private-vulnerability-reporting`).
- Measured: only the latest release is supported, and no response time is promised.

## Availability

- Measured (2026-12-24 04:24 UTC): `colony.missionkit.io`, `colony.missionkit.io/install.sh`, `oligarchy.missionkit.io/game/`, and the `latest.json` and `install.sh` of the latest release answered HTTP 200 after redirects (`curl -IL`).
- Measured: the signature of `SHA256SUMS` in release v0.7.0 verifies with the key pinned in `packaging/install.sh` (`minisign -V`).
- Measured: the TLS certificates expire on 2027-03-20 (`colony.missionkit.io`) and 2027-01-30 (`oligarchy.missionkit.io`); the domain `missionkit.io` expires on 2027-08-03 (`openssl s_client`, `whois`). There is no CAA record.
- Inference: an installed Colony keeps working when these hosts are down. They serve the installer, updates, the engine download and the game page.
- Measured: this repository has no availability or expiry monitoring. Monitoring outside it was not measured.
- Goal: availability and expiry monitoring for the hosts above.

## License

- Measured: Apache License 2.0 (`LICENSE`, `package.json`, `src-tauri/Cargo.toml`; GitHub detects Apache-2.0). Third-party notices are in `NOTICE` and `licenses/`. The names and the logo are not covered by the license ([CONTRIBUTING.md](../CONTRIBUTING.md#names-and-logo)).

## Not a contract

This document describes practice and its measured state. It is not a warranty, a service-level agreement or a support commitment; the license terms govern use of the software.
