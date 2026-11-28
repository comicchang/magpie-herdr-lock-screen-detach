# Changelog

All notable changes to `magpie-herdr-lock-detach` are documented in this file.

## [1.0.0] - 2026-11-28

### Added
- Headless macOS Magpie plugin (`index.mjs` + `lib/supervisor.mjs`) with zero external dependencies, zero sidebar clutter, zero open ports, and instant no-op on Linux/Windows.
- Pure `Foundation` + `IOKit` native Swift watcher (`native/herdr_lock_detach.swift`) without `AppKit` linkage (~2–3 MB RSS, 0.0% idle CPU).
- Full reload & `SIGKILL`-safe handover protocol:
  - Single-instance `flock(LOCK_EX | LOCK_NB)` with exit code `75` (`EX_TEMPFAIL`) handover retries.
  - Kernel-enforced `--watch-parent` combining stdin pipe EOF and `kqueue` `EVFILT_PROC NOTE_EXIT`.
  - Proactive shutdown on Magpie `process.stdin` `end`/`close` before the 2s host timeout.
  - Content-addressed native binary cache with `mkdir` build lock and atomic `rename()`.
- Strict local GUI TUI process classifier excluding `herdr server`, `remote-client-bridge`, non-interactive subcommands, `Herdr.app`, and SSH/Mosh ancestor trees (including `--remote-keybindings` and `mosh-server`).
- Standalone diagnostic CLI (`lib/cli.mjs`) and comprehensive cross-platform + macOS native integration tests.
