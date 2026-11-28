import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNativeBinary, EXIT_CODE_LOCK_BUSY, LockScreenDetachSupervisor } from "../lib/supervisor.mjs";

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

describe("native macOS Foundation+IOKit Lock Screen watcher", () => {
  if (!isMac) {
    test.skip("macOS-only native Swift tests skipped on non-darwin runner", () => {});
    return;
  }

  let sharedDir = "";
  let binaryPath = "";

  // Compile once per suite with generous timeout for cold Xcode/Swift module cache on CI VMs.
  beforeAll(async () => {
    sharedDir = mkdtempSync(join(tmpdir(), "mhsd-native-suite-"));
    const built = await ensureNativeBinary({
      stateDir: sharedDir,
      logger: { error: () => {} },
    });
    binaryPath = built.binaryPath;
  }, 60_000);

  afterAll(() => {
    if (sharedDir) {
      rmSync(sharedDir, { recursive: true, force: true });
    }
  });

  test("compiles without AppKit, passes --self-test (including proc_pidpath), and supports --once --dry-run", () => {
    const otool = execFileSync("/usr/bin/otool", ["-L", binaryPath], { encoding: "utf8" });
    expect(otool).toContain("IOKit.framework");
    expect(otool).not.toContain("AppKit.framework");

    const selfTest = execFileSync(binaryPath, ["--self-test"], { encoding: "utf8" });
    expect(selfTest).toContain("self-test OK");

    const dryRun = execFileSync(binaryPath, ["--once", "--dry-run"], { encoding: "utf8" });
    expect(dryRun).toContain("[manual]");
  });

  test("rejects symlink lock files via O_NOFOLLOW", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhsd-symlink-"));
    try {
      const target = join(dir, "victim.txt");
      const linkLock = join(dir, "watcher.lock");
      writeFileSync(target, "untouched", "utf8");
      symlinkSync(target, linkLock);

      const child = spawn(binaryPath, ["--daemon", "--lock-file", linkLock], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const res = await waitForExit(child, 3000);
      expect(res.code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces single-instance flock (exit 75) and hands over cleanly on stdin EOF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhsd-flock-"));
    try {
      const lockFile = join(dir, "watcher.lock");

      const watcherA = spawn(binaryPath, ["--daemon", "--watch-parent", "--lock-file", lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await waitForStdoutLine(watcherA, /started \(/);

      const watcherB = spawn(binaryPath, ["--daemon", "--watch-parent", "--lock-file", lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const resB = await waitForExit(watcherB, 3000);
      expect(resB.code).toBe(EXIT_CODE_LOCK_BUSY);

      watcherA.stdin.end();
      const resA = await waitForExit(watcherA, 3000);
      expect(resA.code).toBe(0);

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
    const dir = mkdtempSync(join(tmpdir(), "mhsd-sigkill-"));
    try {
      const lockFile = join(dir, "watcher.lock");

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

      parent.kill("SIGKILL");
      await waitForExit(parent, 3000);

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

  test("two overlapping LockScreenDetachSupervisors hand over real native watcher cleanly on reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhsd-e2e-reload-"));
    let supA;
    let supB;
    try {
      supA = new LockScreenDetachSupervisor({
        stateDir: dir,
        binaryPath,
        handoverRetryMs: 60,
        quiet: true,
      });
      supB = new LockScreenDetachSupervisor({
        stateDir: dir,
        binaryPath,
        handoverRetryMs: 60,
        quiet: true,
      });

      await supA.start();
      await new Promise((r) => setTimeout(r, 150));
      expect(supA.getState().state).toBe("running");

      await supB.start();
      const waitContend = Date.now() + 2000;
      while (Date.now() < waitContend && supB.getState().handoverRetries < 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(supB.getState().handoverRetries).toBeGreaterThanOrEqual(1);
      expect(supB.getState().crashAttempts).toBe(0);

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
