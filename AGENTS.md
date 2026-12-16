# Working with ContextDock

## Install or update for an Orca user

When the user asks to install this repository, follow [INSTALL.md](INSTALL.md) from the repository root. The default target is the user's local Mac running Orca. A shared URL alone is not consent to install software.

- Start with `node scripts/setup.mjs --check`. For the Mac app, follow INSTALL.md and run `node scripts/setup-macos.mjs --check`, `node scripts/setup-macos.mjs` and `node scripts/setup-macos.mjs --doctor`. This wraps the existing plugin and Dashboard setup. For web-only installs use `node scripts/setup.mjs` and `node scripts/setup.mjs --doctor`. Verify the requested entry point.
- Leave plugin approval to the user. Report pending approval, conflicts, or missing prerequisites accurately. Protect existing installations, vaults, and user changes.
- For an existing checkout, follow the [update guide](docs/setup.md#更新). Don't enable optional integrations during local setup.

## Customize a local client

Keep the installed personal version local. In a user-requested customization worktree, follow [the client guide](docs/client.md). Never change the running installation, push private changes, deploy to a Hub, or overwrite an unrelated project as part of a customization task. Let the user review and apply through the client.

## Develop or review

Read [CONTRIBUTING.md](CONTRIBUTING.md). Work on source files and regenerate shared artifacts with the repository build script. Keep private paths, mounted data, credentials, and real conversation history out of tracked files. Use isolated fixtures for tests.
