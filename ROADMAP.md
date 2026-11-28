# Roadmap

- [x] Pure `Foundation` + `IOKit` macOS Lock Screen & sleep watcher (zero `AppKit`)
- [x] Kernel `proc_pidpath` + UID pre-signal verification & `O_NOFOLLOW` lock hardening
- [x] Reload-safe Magpie plugin supervision (`flock` handover + `SIGKILL`-proof `--watch-parent`)
- [x] Content-addressed native binary cache with abortable build and cross-platform no-op
- [ ] Optional screen-saver trigger flag (`com.apple.screensaver.didstart`)
- [ ] Optional per-session exclude list (`ignoreSessions`) via plugin `options`
