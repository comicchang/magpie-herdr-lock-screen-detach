import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import plugin, { resetSingletonForTests, start } from "../index.mjs";
import {
  buildWatcherArgs,
  computeSourceHash,
  ensureNativeBinary,
  EXIT_CODE_LOCK_BUSY,
  LockDetachSupervisor,
  resolvePaths,
} from "../lib/supervisor.mjs";

function makeFakeChild(pid = 42001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedWith = [];
  child.stdinEnded = false;
  const origEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => {
    child.stdinEnded = true;
    return origEnd(...args);
  };
  child.kill = (sig) => {
    child.killedWith.push(sig);
    return true;
  };
  return child;
}

describe("buildWatcherArgs & resolvePaths", () => {
  test("builds default daemon args with watch-parent and lock-file", () => {
    const args = buildWatcherArgs({}, "/tmp/test/watcher.lock");
    expect(args).toEqual(["--daemon", "--watch-parent", "--lock-file", "/tmp/test/watcher.lock"]);
  });

  test("honors dryRun, watchSleep=false, watchParent=false, and debounceMs", () => {
    const args = buildWatcherArgs(
      { dryRun: true, watchSleep: false, watchParent: false, debounceMs: 2500 },
      "/tmp/a.lock"
    );
    expect(args).toEqual([
      "--daemon",
      "--lock-file",
      "/tmp/a.lock",
      "--dry-run",
      "--no-sleep",
      "--debounce-ms",
      "2500",
    ]);
  });

  test("uses content-addressed binary path derived from Swift source hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-paths-"));
    try {
      const hash = computeSourceHash();
      expect(hash).toMatch(/^[0-9a-f]{12}$/);
      const paths = resolvePaths({ stateDir: dir, arch: "arm64" });
      expect(paths.binaryPath).toBe(join(dir, `herdr-lock-detach-arm64-${hash}`));
      expect(paths.lockFile).toBe(join(dir, "watcher.lock"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensureNativeBinary (atomic build & pruning)", () => {
  test("skips compilation when cached binary exists and prunes older hashes on rebuild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-build-"));
    try {
      const src = join(dir, "watcher.swift");
      writeFileSync(src, "// synthetic source\n", "utf8");
      const oldBin = join(dir, "herdr-lock-detach-arm64-000000000000");
      writeFileSync(oldBin, "old", "utf8");
      const bin = join(dir, "herdr-lock-detach-arm64-111111111111");

      let compileCalls = 0;
      const fakeCompile = async (_bin, args) => {
        compileCalls += 1;
        const outIdx = args.indexOf("-o");
        writeFileSync(args[outIdx + 1], "#!/bin/sh\nexit 0\n", "utf8");
      };

      const first = await ensureNativeBinary({
        sourcePath: src,
        binaryPath: bin,
        stateDir: dir,
        compileFn: fakeCompile,
        logger: { error: () => {} },
      });
      expect(first.built).toBe(true);
      expect(compileCalls).toBe(1);
      expect(existsSync(bin)).toBe(true);
      expect(existsSync(oldBin)).toBe(false);

      const second = await ensureNativeBinary({
        sourcePath: src,
        binaryPath: bin,
        stateDir: dir,
        compileFn: fakeCompile,
        logger: { error: () => {} },
      });
      expect(second.built).toBe(false);
      expect(compileCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("removes temporary binary and build lock on compile error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-build-err-"));
    try {
      const src = join(dir, "watcher.swift");
      writeFileSync(src, "// broken\n", "utf8");
      const bin = join(dir, "herdr-lock-detach-arm64-bad");

      await expect(
        ensureNativeBinary({
          sourcePath: src,
          binaryPath: bin,
          stateDir: dir,
          compileFn: async (_b, args) => {
            writeFileSync(args[args.indexOf("-o") + 1], "partial", "utf8");
            throw new Error("syntax error");
          },
          logger: { error: () => {} },
        })
      ).rejects.toThrow("syntax error");

      expect(existsSync(bin)).toBe(false);
      expect(existsSync(join(dir, ".build.lock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LockDetachSupervisor reload handover, backoff & cross-platform safety", () => {
  test("cleanly no-ops on non-macOS platforms without building or spawning", async () => {
    let spawned = false;
    const sup = new LockDetachSupervisor({
      platform: "linux",
      quiet: true,
      spawnFn: () => {
        spawned = true;
        return makeFakeChild();
      },
    });
    const res = await sup.start();
    expect(res).toEqual({ ok: true, state: "skipped" });
    expect(spawned).toBe(false);
    expect(sup.getState().state).toBe("skipped");
  });

  test("cleanly no-ops when options.enabled is false", async () => {
    let spawned = false;
    const sup = new LockDetachSupervisor({
      platform: "darwin",
      enabled: false,
      quiet: true,
      spawnFn: () => {
        spawned = true;
        return makeFakeChild();
      },
    });
    const res = await sup.start();
    expect(res).toEqual({ ok: true, state: "skipped" });
    expect(spawned).toBe(false);
  });

  test("handles hot-reload lock busy (exit 75) as seamless handover without crash backoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-handover-"));
    try {
      const bin = join(dir, "fake-bin");
      writeFileSync(bin, "bin", "utf8");
      const children = [];
      const sup = new LockDetachSupervisor({
        platform: "darwin",
        stateDir: dir,
        binaryPath: bin,
        handoverRetryMs: 25,
        quiet: true,
        spawnFn: () => {
          const c = makeFakeChild(50000 + children.length);
          children.push(c);
          return c;
        },
      });

      await sup.start();
      expect(children.length).toBe(1);
      expect(sup.getState().state).toBe("running");

      // Simulate previous host still holding flock -> watcher exits 75.
      children[0].emit("exit", EXIT_CODE_LOCK_BUSY, null);
      expect(sup.getState().state).toBe("waiting-handover");
      expect(sup.getState().handoverRetries).toBe(1);
      expect(sup.getState().crashAttempts).toBe(0);

      // Wait for fast handover retry to spawn second attempt and take over.
      await new Promise((r) => setTimeout(r, 60));
      expect(children.length).toBe(2);
      expect(sup.getState().state).toBe("running");
      expect(sup.getState().pid).toBe(50001);

      sup.stop();
      expect(children[1].stdinEnded).toBe(true);
      expect(children[1].killedWith).toContain("SIGTERM");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applies bounded exponential backoff on unexpected crash and cancels cleanly on stop()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mhld-backoff-"));
    try {
      const bin = join(dir, "fake-bin");
      writeFileSync(bin, "bin", "utf8");
      const children = [];
      const sup = new LockDetachSupervisor({
        platform: "darwin",
        stateDir: dir,
        binaryPath: bin,
        baseBackoffMs: 30,
        maxBackoffMs: 120,
        quiet: true,
        spawnFn: () => {
          const c = makeFakeChild(60000 + children.length);
          children.push(c);
          return c;
        },
      });

      await sup.start();
      children[0].emit("exit", 1, null);
      expect(sup.getState().state).toBe("backing-off");
      expect(sup.getState().crashAttempts).toBe(1);

      await new Promise((r) => setTimeout(r, 60));
      expect(children.length).toBe(2);

      // Stop before another exit; emitting exit after stop must NOT reschedule.
      sup.stop();
      children[1].emit("exit", 1, null);
      await new Promise((r) => setTimeout(r, 60));
      expect(children.length).toBe(2);
      expect(sup.getState().state).toBe("stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("programmatic start() and default Magpie plugin export have zero auth hooks", async () => {
    resetSingletonForTests();
    expect(plugin.id).toBe("herdr-lock-detach");
    expect(typeof plugin.server).toBe("function");
    expect(plugin.auth).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "mhld-entry-"));
    try {
      const handle = start({
        platform: "linux",
        stateDir: dir,
        bindProcessSignals: false,
        quiet: true,
      });
      const res = await handle.ready;
      expect(res.state).toBe("skipped");
      handle.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
