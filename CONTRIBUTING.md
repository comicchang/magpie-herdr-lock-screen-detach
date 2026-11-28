# Contributing to magpie-herdr-lock-detach

Thank you for helping improve `magpie-herdr-lock-detach`.

## Design Principles

1. **Zero external npm dependencies**: Keep `index.mjs` and `lib/*.mjs` pure ESM using Node.js built-ins only.
2. **Zero AppKit / zero polling**: Keep the native macOS watcher strictly on `Foundation` + `IOKit` event sources with 0.0% idle CPU.
3. **Never touch `herdr server` or remote sessions**: Any change to the process classifier must include positive and negative cases in `--self-test`.
4. **Reload & orphan safety**: Never block Magpie's `server()` hook, never leak to `stdout`, and preserve `flock` + `--watch-parent` guarantees.

## Local Verification

Before opening a pull request, run:

```bash
make check
```

On macOS, this verifies JavaScript syntax, supervisor unit tests, sanitization guardrails, Swift compilation, zero-AppKit linkage (`otool -L`), `flock` handover, `SIGKILL` orphan prevention, and SVG/README link integrity.
