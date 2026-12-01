# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [1.0.0] - unreleased

### Added

- Rules from `.agents/rules/` of the home directory, the working directory and its parents, and the folders between the working directory and a touched file.
- `paths:` (or `globs:`) frontmatter: a rule loads once the agent reads, writes or edits a matching file.
- Each rule loads once per session, and again, marked as updated, when its file changes. The session log is the record, so resume and fork need no plugin state.
- Settings: `rulesDir`, `maxBytes`, `maxFileBytes`, `exclude`, `outsideWorkspace`.
- Symbolic links to rule files and folders are followed; outside the home rules folder, only when they stay inside the directory owning the rules folder.
- A rules folder outside the home directory loads only when owned by the user or the administrator and not writable by every user. Files under `node_modules`, `vendor` and `.git` bring no rules folder.
- A `paths:` key that gives no glob is reported, never turned into an always-on rule.
- An unreadable rule file or folder is skipped and reported once; the other rules still load.
- English, French and Chinese display text.

[1.0.0]: https://github.com/YohannHommet/dsh-scoped-rules/releases/tag/v1.0.0
