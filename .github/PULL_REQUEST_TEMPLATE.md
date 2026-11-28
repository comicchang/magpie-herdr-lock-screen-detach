## Summary

- What changed and why?

## Checklist

- [ ] `make check` passes locally (lint + unit tests + sanitization + docs-check + macOS native tests)
- [ ] Zero external npm dependencies added
- [ ] Process classifier changes include both match and exclusion cases in `--self-test`
- [ ] Reload / shutdown timing invariants (`flock` exit 75, `--watch-parent`) remain intact
