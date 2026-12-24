# Security Policy

Colony is a desktop app for Linux. It opens folders, runs terminals and starts agent CLIs and a local engine on the user's machine. Reports about the app, its installer, its updater or its release files are welcome.

## Supported versions

Only the [latest release](https://github.com/mission-kit/colony/releases/latest) is supported. Fixes go into the next release; there is no long-term-support branch.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: the **Security** tab of this repository, then **Report a vulnerability**. It opens an advisory that only you and the maintainers can read.

If that button is not available to you, open a public issue that says only that you have a security report and need a private channel. Leave out technical detail, reproduction steps and proof of concept.

Please include:

- the Colony version (`Help → About Colony…`) and how it was installed (`install.sh`, AppImage, `.deb`, distro package or a local build);
- the Linux distribution, and the engine version (`Settings → Engine…`) when the engine is involved;
- the steps to reproduce, what you expected and what happened;
- the impact you believe it has.

## What to expect

The project is maintained on a best-effort basis. There is no contractual response time and no bug bounty. Please allow a reasonable time for a fix before publishing, and say so if you have a disclosure date.

## Scope

- In scope: Colony itself, `packaging/install.sh`, the in-app updater, the release files and their signatures, and the workflows of this repository.
- The Agent Kit engine has its own policy: [mission-kit/agent-kit](https://github.com/mission-kit/agent-kit/blob/main/SECURITY.md).
- Terminals and agent CLIs started from Colony run with the user's own permissions. That is how the app works, not a vulnerability. A way to start them, or to approve a request, without the user's action is in scope.
