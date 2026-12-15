# Working with ContextDock

## Install or update for an Orca user

When the user asks to install this repository, follow [INSTALL.md](INSTALL.md) from the repository root. The default target is the user's local Mac running Orca. A shared URL alone is not consent to install software.

- Start with `node scripts/setup.mjs --check`. Use `node scripts/setup.mjs` for installation and `node scripts/setup.mjs --doctor` for verification.
- Leave plugin approval to the user. Report pending approval, conflicts, or missing prerequisites accurately. Protect existing installations, vaults, and user changes.
- For an existing checkout, follow the [update guide](docs/setup.md#更新). Don't enable optional integrations during local setup.

## Develop or review

Read [CONTRIBUTING.md](CONTRIBUTING.md). Work on source files and regenerate shared artifacts with the repository build script. Keep private paths, mounted data, credentials, and real conversation history out of tracked files. Use isolated fixtures for tests.
