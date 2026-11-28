import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNativeBinary, EXIT_CODE_LOCK_BUSY } from "../lib/supervisor.mjs";

const isMac = process.platform === "darwin";

function waitForExit(child, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      reject(new Error(`Timed out waiting for child pid=${child.pid} to exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function waitForStdoutLine(child, pattern, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for stdout matching ${pattern}. Got:\n${buf}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf += String(chunk);
      if (pattern.test(buf)) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve(buf);
      }
    };
    child.stdout.on("data", onData);
  });
}

describe("native macOS Foundation+IOKit watcher", () => {
  if (!isMac) {
    test.skip("macOS-only native Swift tests skipped on non-darwin runner", () => {});
    return;
  }

  test("compiles without AppKit, passes --self-test, and supports --once --dry-run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-native-"));
    try {
      const { binaryPath } = await ensureNativeBinary({
        stateDir: dir,
        logger: { error: () => {} },
      });

      // Verify zero AppKit linkage (pure Foundation + IOKit).
      const otool = execFileSync("/usr/bin/otool", ["-L", binaryPath], { encoding: "utf8" });
      expect(otool).toContain("IOKit.framework");
      expect(otool).not.toContain("AppKit.framework");

      const selfTest = execFileSync(binaryPath, ["--self-test"], { encoding: "utf8" });
      expect(selfTest).toContain("self-test OK");

      const dryRun = execFileSync(binaryPath, ["--once", "--dry-run"], { encoding: "utf8" });
      expect(dryRun).toContain("[manual]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces single-instance flock (exit 75) and hands over cleanly on stdin EOF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-flock-"));
    try {
      const { binaryPath } = await ensureNativeBinary({
        stateDir: dir,
        logger: { error: () => {} },
      });
      const lockFile = join(dir, "watcher.lock");

      // Start Watcher A holding the lock.
      const watcherA = spawn(binaryPath, ["--daemon", "--watch-parent", "--lock-file", lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await waitForStdoutLine(watcherA, /started \(/);

      // Start Watcher B against the same lock -> must exit immediately with code 75.
      const watcherB = spawn(binaryPath, ["--daemon", "--watch-parent", "--lock-file", lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const resB = await waitForExit(watcherB, 3000);
      expect(resB.code).toBe(EXIT_CODE_LOCK_BUSY);

      // Close Watcher A's stdin pipe (simulates parent dying or Magpie closing host stdin) ->
      // Watcher A must exit cleanly with code 0 and release flock.
      watcherA.stdin.end();
      const resA = await waitForExit(watcherA, 3000);
      expect(resA.code).toBe(0);

      // Watcher C can now acquire the lock immediately.
      const watcherC = spawn(binaryPath, ["--daemon", "--watch-parent", "--lock-file", lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await waitForStdoutLine(watcherC, /started \(/);
      watcherC.kill("SIGTERM");
      const resC = await waitForExit(watcherC, 3000);
      expect(resC.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exits automatically with zero orphan even when parent process is SIGKILLed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-sigkill-"));
    try {
      const { binaryPath } = await ensureNativeBinary({
        stateDir: dir,
        logger: { error: () => {} },
      });
      const lockFile = join(dir, "watcher.lock");

      // Spawn an intermediate Node process that spawns the watcher and prints its PID,
      // then SIGKILL the intermediate parent so no JS exit hook can ever run.
      const helperScript = `
        const { spawn } = require("node:child_process");
        const child = spawn(${JSON.stringify(binaryPath)}, ["--daemon", "--watch-parent", "--lock-file", ${JSON.stringify(lockFile)}], {
          stdio: ["pipe", "pipe", "pipe"]
        });
        child.stdout.on("data", (d) => {
          if (String(d).includes("started (")) {
            console.log("WATCHER_PID=" + child.pid);
          }
        });
        setInterval(() => {}, 60000);
      `;
      const parent = spawn(process.execPath, ["-e", helperScript], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = await waitForStdoutLine(parent, /WATCHER_PID=\d+/);
      const watcherPid = Number(out.match(/WATCHER_PID=(\d+)/)[1]);
      expect(Number.isInteger(watcherPid) && watcherPid > 1).toBe(true);

      // Hard-kill the parent (SIGKILL) — mirrors Magpie host.go:780 killing host.js after 2s.
      parent.kill("SIGKILL");
      await waitForExit(parent, 3000);

      // Poll briefly to verify the Swift watcher dies on its own via kernel pipe EOF + kqueue NOTE_EXIT.
      const deadline = Date.now() + 2500;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(watcherPid, 0);
          await new Promise((r) => setTimeout(r, 40));
        } catch (err) {
          if (err?.code === "ESRCH") {
            alive = false;
            break;
          }
          throw err;
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two overlapping LockDetachSupervisors hand over real native watcher cleanly on reload", async () => {
    const { LockDetachSupervisor } = await import("../lib/supervisor.mjs");
    const dir = mkdtempSync(join(tmpdir(), "mhld-e2e-reload-"));
    let supA;
    let supB;
    try {
      const { binaryPath } = await ensureNativeBinary({
        stateDir: dir,
        logger: { error: () => {} },
      });
      supA = new LockDetachSupervisor({
        stateDir: dir,
        binaryPath,
        handoverRetryMs: 60,
        quiet: true,
      });
      supB = new LockDetachSupervisor({
        stateDir: dir,
        binaryPath,
        handoverRetryMs: 60,
        quiet: true,
      });

      await supA.start();
      // Give Watcher A a moment to acquire flock.
      await new Promise((r) => setTimeout(r, 150));
      expect(supA.getState().state).toBe("running");

      // Start overlapping Supervisor B (simulates Magpie hot-reload starting new host before old exits).
      await supB.start();
      const waitContend = Date.now() + 2000;
      while (Date.now() < waitContend && supB.getState().handoverRetries < 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(supB.getState().handoverRetries).toBeGreaterThanOrEqual(1);
      expect(supB.getState().crashAttempts).toBe(0);

      // Old Host A stops -> New Host B must take over flock and stabilize in `running`.
      supA.stop();
      const waitTakeover = Date.now() + 2500;
      while (Date.now() < waitTakeover) {
        const st = supB.getState();
        if (st.state === "running" && st.pid) {
          await new Promise((r) => setTimeout(r, 180));
          if (supB.getState().state === "running" && supB.getState().pid === st.pid) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(supB.getState().state).toBe("running");
      expect(supB.getState().pid).toBeGreaterThan(1);
      expect(supB.getState().crashAttempts).toBe(0);
    } finally {
      supA?.stop();
      supB?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
