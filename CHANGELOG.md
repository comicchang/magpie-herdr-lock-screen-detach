# Changelog

All notable changes to `magpie-herdr-lock-screen-detach` are documented in this file.

## [1.1.0] - 2026-11-28

### Changed
- Renamed plugin, package, CLI, and native binary from `Lock` to **Lock Screen** (`Herdr Lock Screen Detach` / `magpie-herdr-lock-screen-detach`) for immediate clarity.
- Upgraded visual packaging with a dedicated dark-mode `hero-banner.svg`, refreshed `architecture.svg`, and polished bilingual README.

### Security & Stability Hardening
- **Shared host signal safety (`index.mjs`)**: Removed `SIGTERM`/`SIGINT` process listeners from the plugin so Magpie's shared `host.js` termination signals are never swallowed (shutdown continues via `process.stdin` EOF + `beforeExit`/`exit` + kernel `--watch-parent`).
- **Kernel pre-signal verification (`native/herdr_lock_screen_detach.swift`)**: Added `proc_pidpath()` + `proc_pidinfo(PROC_PIDTBSDINFO)` verification immediately before `kill(pid, SIGTERM)` to prevent `argv[0]` spoofing and PID-reuse TOCTOU races.
- **Symlink & permission hardening**: Enforced `O_NOFOLLOW | O_CLOEXEC` on `watcher.lock` and `0700` permissions on the cache/state directory.
- **Guaranteed sleep release**: Wrapped `IOAllowPowerChange()` in `defer` inside `handleWillSleep` so macOS sleep can never be delayed.
- **Reload build safety (`lib/supervisor.mjs`)**: Added `AbortSignal` cancellation for in-flight `swiftc` builds on `stop()`, a 5-minute grace window before pruning older content-addressed binaries, and stderr forwarding for actual detach/dry-run sweep actions.

## [1.0.0] - 2026-11-28

### Added
- Initial release of the headless macOS Magpie plugin and pure `Foundation` + `IOKit` Lock Screen / sleep watcher.
- Single-instance BSD `flock` handover (`exit 75`), kernel-enforced `--watch-parent` (`stdin` EOF + `kqueue NOTE_EXIT`), and cross-platform no-op on Linux/Windows.
