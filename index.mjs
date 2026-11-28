// magpie-herdr-lock-screen-detach — Headless macOS Magpie plugin.
// Cleanly detaches local GUI terminal `herdr` TUI clients on macOS Lock Screen / sleep
// while keeping `herdr server` and all background panes/agents untouched.
//
// Reload & shutdown discipline for Magpie's shared Bun plugin host (`host.js`):
//   1. `server()` is strictly non-blocking (returns `{}` immediately so host init never stalls).
//   2. Hooks `process.stdin` `end`/`close` (fired immediately when Magpie calls `h.in.Close()`),
//      `beforeExit`, and `exit` to tear down the native child promptly.
//   3. Intentionally does NOT install `SIGTERM`/`SIGINT` listeners on the shared `host.js`
//      process (installing them in Node/Bun would swallow default termination signals).
//      Instead, the native child uses `--watch-parent` (stdin pipe EOF + kqueue NOTE_EXIT)
//      and `--lock-file` (flock), eliminating orphans even under SIGTERM or SIGKILL.

import { LockScreenDetachSupervisor } from "./lib/supervisor.mjs";

let singletonSupervisor = null;
let lifecycleCleanup = null;

function bindHostShutdown(supervisor, options = {}) {
  const onStop = () => {
    supervisor.stop();
  };

  process.once("exit", onStop);
  process.once("beforeExit", onStop);

  // Magpie stops an old plugin host by closing its stdin (`h.in.Close()`).
  // Stopping proactively on stdin EOF hands over the flock immediately instead of waiting 2s.
  const watchStdin =
    options.watchHostStdin !== false &&
    process.stdin &&
    !process.stdin.isTTY &&
    !process.stdin.destroyed &&
    process.stdin.readable;

  if (watchStdin) {
    process.stdin.once("end", onStop);
    process.stdin.once("close", onStop);
  }

  return () => {
    process.removeListener("exit", onStop);
    process.removeListener("beforeExit", onStop);
    if (watchStdin) {
      process.stdin.removeListener("end", onStop);
      process.stdin.removeListener("close", onStop);
    }
  };
}

export function start(options = {}) {
  const supervisor = new LockScreenDetachSupervisor(options);
  const unbind = options.bindProcessSignals === false ? () => {} : bindHostShutdown(supervisor, options);
  const ready = supervisor.start();
  return {
    supervisor,
    ready,
    stop: () => {
      unbind();
      return supervisor.stop();
    },
  };
}

export function resetSingletonForTests() {
  if (lifecycleCleanup) {
    lifecycleCleanup();
    lifecycleCleanup = null;
  }
  if (singletonSupervisor) {
    singletonSupervisor.stop();
    singletonSupervisor = null;
  }
}

export default {
  id: "herdr-lock-screen-detach",
  server: async (_input, options) => {
    const opts = options && typeof options === "object" ? options : {};
    if (process.platform !== "darwin" || opts.enabled === false) {
      return {};
    }
    if (!singletonSupervisor) {
      const sup = new LockScreenDetachSupervisor(opts);
      singletonSupervisor = sup;
      lifecycleCleanup = bindHostShutdown(sup, opts);
      // Kick off asynchronously so Magpie plugin host init is never blocked by swiftc or handover.
      sup.start().catch((err) => {
        console.error("[herdr-lock-screen-detach] startup error:", err?.message || err);
      });
    }
    return {};
  },
};
