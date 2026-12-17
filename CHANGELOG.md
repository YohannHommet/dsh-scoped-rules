# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2026-12-17

### Added

- A `bash` command counts as touching the files it names, so a scoped rule loads when the agent works through the shell. A command that fails still counts.
- A `paths:` glob starting with `!` excludes files the rule's other globs match.

### Changed

- `engines.dsh` and the optional `@deepseek-ai/*` peers have no upper limit (`>=0.2.2-rc.5`, `>=3.19.0`). DSH refused the plugin on 0.3.0-rc.2 (`requirements {"engines.dsh":"^0.2.2-rc.5"}`), and every DSH release would have needed a plugin release. CI now runs on the newest published DSH packages, weekly too, to catch a break in the DSH packages the plugin imports.

## [1.0.1] - 2026-12-03

### Fixed

- The `@deepseek-ai/*` peers are optional, so pnpm no longer installs them. That installation failed with `ERR_PNPM_NO_MATCHING_VERSION` on `@deepseek-ai/dsh-llm` (the `^0.2.2-rc.5` range is resolved without prereleases, and the harness publishes prereleases only). The plugin still loads them from the running DSH installation.

## [1.0.0] - 2026-12-01

### Added

- Rules from `.agents/rules/` of the home directory, the working directory and its parents, and the folders between the working directory and a touched file.
- In a git worktree, the main checkout and the folders between it and the worktree bring no rules, so the worktree's rules load once.
- `paths:` (or `globs:`) frontmatter: a rule loads once the agent reads, writes or edits a matching file.
- `alwaysApply: true` makes a rule always apply, whatever `paths:` or `globs:` holds.
- `*` and `**` do not match names starting with a dot: `.github/**/*.yml` matches those.
- Each rule loads once per session, and again, marked as updated, when its file changes. The session log is the record, so resume and fork need no plugin state.
- A loaded rule is withdrawn, with a one-line notice, when its file is deleted or when it belongs to a project the agent left.
- Settings: `rulesDir`, `maxBytes`, `maxFileBytes`, `exclude`, `outsideWorkspace`.
- Symbolic links to rule files and folders are followed; outside the home rules folder, only when they stay inside the directory owning the rules folder. A file reached twice loads once.
- Each folder on the way to a rule, `.agents` included, and each rule file must be owned by the user or root and not writable by every user (not checked on Windows).
- Files under `node_modules`, `vendor`, `.git`, `site-packages`, `dist-packages`, `bower_components`, `.venv` and `venv` bring no rules folder.
- At most 256 folders per rules folder and 512 rule files per step. The home rules folder is read first.
- A `paths:` key that gives no glob, or a frontmatter that is not closed, is reported, never turned into an always-on rule.
- An unreadable rule file or folder is skipped and reported once; the other rules still load.
- English and Chinese display text.

[1.0.0]: https://github.com/YohannHommet/dsh-scoped-rules/releases/tag/v1.0.0
[1.0.1]: https://github.com/YohannHommet/dsh-scoped-rules/releases/tag/v1.0.1
[1.1.0]: https://github.com/YohannHommet/dsh-scoped-rules/releases/tag/v1.1.0
