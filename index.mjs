// magpie-herdr-lock-detach — Headless macOS Magpie plugin.
// Cleanly detaches local GUI terminal `herdr` TUI clients on macOS screen lock / sleep
// while keeping `herdr server` and all background panes/agents untouched.
//
// Reload & shutdown discipline for Magpie's Bun plugin host (`host.js`):
//   1. `server()` is strictly non-blocking (returns `{}` immediately so host init never stalls).
//   2. Hooks `process.stdin` `end`/`close` (fired immediately when Magpie calls `h.in.Close()`),
//      `SIGTERM`, `SIGINT`, `beforeExit`, and `exit` to tear down the native child promptly.
//   3. Native child runs with `--watch-parent` (stdin pipe EOF + kqueue NOTE_EXIT) and
//      `--lock-file` (flock), eliminating orphans and double-watchers even under SIGKILL.

import { LockDetachSupervisor } from "./lib/supervisor.mjs";

let singletonSupervisor = null;
let lifecycleCleanup = null;

function bindHostShutdown(supervisor, options = {}) {
  const onStop = () => {
    supervisor.stop();
  };

  process.once("exit", onStop);
  process.once("beforeExit", onStop);
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);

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
    process.removeListener("SIGTERM", onStop);
    process.removeListener("SIGINT", onStop);
    if (watchStdin) {
      process.stdin.removeListener("end", onStop);
      process.stdin.removeListener("close", onStop);
    }
  };
}

export function start(options = {}) {
  const supervisor = new LockDetachSupervisor(options);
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
  id: "herdr-lock-detach",
  server: async (_input, options) => {
    const opts = options && typeof options === "object" ? options : {};
    if (process.platform !== "darwin" || opts.enabled === false) {
      return {};
    }
    if (!singletonSupervisor) {
      const sup = new LockDetachSupervisor(opts);
      singletonSupervisor = sup;
      lifecycleCleanup = bindHostShutdown(sup, opts);
      // Kick off asynchronously so Magpie plugin host init is never blocked by swiftc or handover.
      sup.start().catch((err) => {
        console.error("[herdr-lock-detach] startup error:", err?.message || err);
      });
    }
    return {};
  },
};
