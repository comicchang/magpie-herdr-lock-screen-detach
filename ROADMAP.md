# Roadmap

- [x] Pure `Foundation` + `IOKit` macOS lock/sleep watcher (zero `AppKit`)
- [x] Reload-safe Magpie plugin supervision (`flock` handover + `SIGKILL`-proof `--watch-parent`)
- [x] Content-addressed native binary cache and cross-platform no-op
- [ ] Optional screen-saver trigger flag (`com.apple.screensaver.didstart`)
- [ ] Optional per-session exclude list (`ignoreSessions`) via plugin `options`
