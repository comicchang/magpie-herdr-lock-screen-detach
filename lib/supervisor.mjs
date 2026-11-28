// Reload-safe supervisor & content-addressed native Swift builder for magpie-herdr-lock-screen-detach.
// Zero external dependencies (Node built-ins only).

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = dirname(__dir);
export const DEFAULT_SOURCE_PATH = join(PACKAGE_ROOT, "native", "herdr_lock_screen_detach.swift");

// Exit code emitted by the native watcher when another live watcher holds the flock.
export const EXIT_CODE_LOCK_BUSY = 75;

const DEFAULT_HANDOVER_RETRY_MS = 400;
const DEFAULT_BASE_BACKOFF_MS = 2000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_STABLE_RUN_MS = 10_000;
const DEFAULT_BUILD_TIMEOUT_MS = 180_000;
const DEFAULT_BUILD_LOCK_STALE_MS = 180_000;
const DEFAULT_PRUNE_GRACE_MS = 5 * 60 * 1000;

export function resolveStateDir(options = {}, env = process.env) {
  const explicit =
    (typeof options.stateDir === "string" && options.stateDir.trim()) ||
    (typeof env?.MAGPIE_HERDR_LOCK_SCREEN_DETACH_DIR === "string" &&
      env.MAGPIE_HERDR_LOCK_SCREEN_DETACH_DIR.trim());
  if (explicit) return explicit;
  const xdgCache = typeof env?.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim();
  const base = xdgCache || join(env?.HOME || homedir(), ".cache");
  return join(base, "magpie-herdr-lock-screen-detach");
}

export function computeSourceHash(sourcePath = DEFAULT_SOURCE_PATH) {
  const bytes = readFileSync(sourcePath);
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

export function resolvePaths(options = {}, env = process.env) {
  const stateDir = resolveStateDir(options, env);
  const sourcePath =
    (typeof options.sourcePath === "string" && options.sourcePath.trim()) || DEFAULT_SOURCE_PATH;
  const arch = options.arch || process.arch;
  let binaryPath =
    (typeof options.binaryPath === "string" && options.binaryPath.trim()) ||
    (typeof env?.MAGPIE_HERDR_LOCK_SCREEN_DETACH_BIN === "string" &&
      env.MAGPIE_HERDR_LOCK_SCREEN_DETACH_BIN.trim()) ||
    "";
  let sourceHash = "";
  if (!binaryPath && existsSync(sourcePath)) {
    sourceHash = computeSourceHash(sourcePath);
    binaryPath = join(stateDir, `herdr-lock-screen-detach-${arch}-${sourceHash}`);
  } else if (!binaryPath) {
    binaryPath = join(stateDir, `herdr-lock-screen-detach-${arch}`);
  }
  const lockFile =
    (typeof options.lockFile === "string" && options.lockFile.trim()) || join(stateDir, "watcher.lock");
  const statusFile =
    (typeof options.statusFile === "string" && options.statusFile.trim()) || join(stateDir, "status.json");
  return { stateDir, sourcePath, binaryPath, sourceHash, lockFile, statusFile };
}

/**
 * Prune older content-addressed binaries after a grace window so an overlapping
 * retiring host during an in-flight upgrade never hits ENOENT on respawn.
 */
export function pruneStaleBinaries(stateDir, keepBinaryPath, { graceMs = DEFAULT_PRUNE_GRACE_MS } = {}) {
  if (!stateDir || !existsSync(stateDir)) return;
  const now = Date.now();
  try {
    for (const entry of readdirSync(stateDir)) {
      if (!entry.startsWith("herdr-lock-screen-detach-")) continue;
      if (entry.endsWith(".tmp")) continue;
      const full = join(stateDir, entry);
      if (full === keepBinaryPath) continue;
      try {
        if (graceMs > 0) {
          const ageMs = now - statSync(full).mtimeMs;
          if (ageMs < graceMs) continue;
        }
        unlinkSync(full);
      } catch {
        /* best effort cleanup */
      }
    }
  } catch {
    /* ignore */
  }
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

function acquireDirLock(lockDir, ownerNonce, staleMs = DEFAULT_BUILD_LOCK_STALE_MS) {
  const claim = () => {
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, "owner"), ownerNonce, { mode: 0o600 });
    return true;
  };
  try {
    return claim();
  } catch (err) {
    if (err?.code !== "EEXIST") return false;
    try {
      const ageMs = Date.now() - statSync(lockDir).mtimeMs;
      if (ageMs > staleMs) {
        const staleTmp = `${lockDir}.stale.${process.pid}.${Date.now()}`;
        renameSync(lockDir, staleTmp);
        rmSync(staleTmp, { recursive: true, force: true });
        return claim();
      }
    } catch {
      /* race with another cleaner */
    }
    return false;
  }
}

function releaseDirLock(lockDir, ownerNonce) {
  try {
    const ownerFile = join(lockDir, "owner");
    if (!existsSync(ownerFile)) return;
    if (readFileSync(ownerFile, "utf8").trim() !== ownerNonce) return;
    rmSync(lockDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function runSwiftcAsync(swiftcBin, args, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    execFile(swiftcBin, args, { encoding: "utf8", timeout: timeoutMs, signal }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || err).trim();
        reject(new Error(`swiftc failed: ${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Ensure the content-addressed native watcher binary exists.
 * Safe under concurrent Magpie host reloads: uses 0700 state dir, mkdir build lock,
 * abortable swiftc execution, and atomic temp-file rename.
 */
export async function ensureNativeBinary({
  sourcePath = DEFAULT_SOURCE_PATH,
  binaryPath,
  stateDir,
  swiftcBin = "/usr/bin/swiftc",
  force = false,
  timeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  pruneGraceMs = DEFAULT_PRUNE_GRACE_MS,
  signal,
  compileFn = runSwiftcAsync,
  logger = console,
} = {}) {
  if (!binaryPath) {
    const resolved = resolvePaths({ sourcePath, stateDir });
    binaryPath = resolved.binaryPath;
    stateDir = resolved.stateDir;
  }
  if (!force && existsSync(binaryPath)) {
    return { binaryPath, built: false };
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`Native Swift source not found: ${sourcePath}`);
  }
  const dir = stateDir || dirname(binaryPath);
  ensurePrivateDir(dir);

  const buildLockDir = join(dir, ".build.lock");
  const lockOwner = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  let heldLock = false;

  while (!heldLock) {
    if (signal?.aborted) {
      throw new Error("build aborted");
    }
    if (!force && existsSync(binaryPath)) {
      return { binaryPath, built: false };
    }
    heldLock = acquireDirLock(buildLockDir, lockOwner);
    if (!heldLock) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for build lock: ${buildLockDir}`);
      }
      await sleep(200, signal);
    }
  }

  const tmpBin = `${binaryPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    if (!force && existsSync(binaryPath)) {
      return { binaryPath, built: false };
    }
    logger.error?.(`[herdr-lock-screen-detach] compiling native watcher -> ${binaryPath}`);
    await compileFn(
      swiftcBin,
      ["-O", "-framework", "Foundation", "-framework", "IOKit", sourcePath, "-o", tmpBin],
      timeoutMs,
      signal
    );
    chmodSync(tmpBin, 0o700);
    renameSync(tmpBin, binaryPath);
    pruneStaleBinaries(dir, binaryPath, { graceMs: pruneGraceMs });
    return { binaryPath, built: true };
  } catch (err) {
    try {
      if (existsSync(tmpBin)) unlinkSync(tmpBin);
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    releaseDirLock(buildLockDir, lockOwner);
  }
}

export function buildWatcherArgs(options = {}, lockFile = "") {
  const args = ["--daemon"];
  if (options.watchParent !== false) {
    args.push("--watch-parent");
  }
  if (lockFile) {
    args.push("--lock-file", lockFile);
  }
  if (options.dryRun === true) {
    args.push("--dry-run");
  }
  if (options.watchSleep === false) {
    args.push("--no-sleep");
  }
  if (options.debounceMs !== undefined) {
    const ms = Number(options.debounceMs);
    if (Number.isInteger(ms) && ms >= 0) {
      args.push("--debounce-ms", String(ms));
    }
  }
  return args;
}

export class LockScreenDetachSupervisor {
  constructor(options = {}) {
    this.options = options && typeof options === "object" ? options : {};
    this.platform = this.options.platform || process.platform;
    this.env = this.options.env || process.env;
    this.paths = resolvePaths(this.options, this.env);
    this.spawnFn = this.options.spawnFn || spawn;
    this.ensureBinaryFn = this.options.ensureBinaryFn || ensureNativeBinary;
    this.logger = this.options.logger || console;
    this.handoverRetryMs =
      Number.isFinite(Number(this.options.handoverRetryMs)) && Number(this.options.handoverRetryMs) > 0
        ? Number(this.options.handoverRetryMs)
        : DEFAULT_HANDOVER_RETRY_MS;
    this.baseBackoffMs =
      Number.isFinite(Number(this.options.baseBackoffMs)) && Number(this.options.baseBackoffMs) > 0
        ? Number(this.options.baseBackoffMs)
        : DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs =
      Number.isFinite(Number(this.options.maxBackoffMs)) && Number(this.options.maxBackoffMs) > 0
        ? Number(this.options.maxBackoffMs)
        : DEFAULT_MAX_BACKOFF_MS;
    this.stableRunMs =
      Number.isFinite(Number(this.options.stableRunMs)) && Number(this.options.stableRunMs) >= 0
        ? Number(this.options.stableRunMs)
        : DEFAULT_STABLE_RUN_MS;
    this.maxLogs = Number(this.options.maxLogs) > 0 ? Number(this.options.maxLogs) : 100;

    this.state = "idle"; // idle | skipped | building | running | waiting-handover | backing-off | stopped | error
    this.child = null;
    this.pid = null;
    this.startedAt = null;
    this.spawnEpochMs = 0;
    this.lastExit = null;
    this.lastError = null;
    this.stopped = false;
    this.handoverRetries = 0;
    this.crashAttempts = 0;
    this.retryTimer = null;
    this.logs = [];
    this._startPromise = null;
    this._buildAbort = null;
    this._warnedHandover = false;
  }

  _log(level, msg) {
    const text = String(msg || "").trim();
    if (!text) return;
    const entry = `${new Date().toISOString()} [${level}] ${text}`;
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    if (this.options.quiet) return;
    // Always write to stderr (`console.error`) so Magpie's host.js JSON-RPC stdout is never polluted.
    const isActionLine = level === "out" && (text.includes("sent SIGTERM") || text.includes("would SIGTERM"));
    if (level === "err" || level === "sys" || isActionLine) {
      this.logger.error?.(`[herdr-lock-screen-detach] ${text}`);
    }
  }

  _clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  start() {
    if (this.options.enabled === false) {
      this.state = "skipped";
      this._log("sys", "disabled by options.enabled=false");
      return Promise.resolve({ ok: true, state: this.state });
    }
    if (this.platform !== "darwin") {
      this.state = "skipped";
      this._log("sys", `non-macOS platform (${this.platform}); watcher inactive`);
      return Promise.resolve({ ok: true, state: this.state });
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    this.stopped = false;
    this._startPromise = this._boot().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _boot() {
    if (this.stopped) return { ok: true, state: "stopped" };
    if (this.child && this.state === "running") {
      return { ok: true, state: "running", pid: this.pid };
    }

    let binaryPath = this.paths.binaryPath;
    if (!existsSync(binaryPath) || this.options.forceRebuild === true) {
      this.state = "building";
      this._buildAbort = new AbortController();
      try {
        const res = await this.ensureBinaryFn({
          sourcePath: this.paths.sourcePath,
          binaryPath: this.paths.binaryPath,
          stateDir: this.paths.stateDir,
          swiftcBin: this.options.swiftcBin,
          force: this.options.forceRebuild === true,
          signal: this._buildAbort.signal,
          logger: this.options.quiet ? { error: () => {} } : this.logger,
        });
        binaryPath = res.binaryPath;
        this.paths.binaryPath = binaryPath;
      } catch (err) {
        if (this.stopped) return { ok: true, state: "stopped" };
        this.state = "error";
        this.lastError = err?.message || String(err);
        this._log("err", `native watcher build failed: ${this.lastError}`);
        return { ok: false, state: this.state, error: this.lastError };
      } finally {
        this._buildAbort = null;
      }
    }

    if (this.stopped) return { ok: true, state: "stopped" };
    return this._spawnWatcher(binaryPath);
  }

  _writeStatus() {
    const statusFile = this.paths?.statusFile;
    if (!statusFile) return;
    try {
      ensurePrivateDir(dirname(statusFile));
      const payload = {
        schema_version: 1,
        updatedAt: new Date().toISOString(),
        hostPid: process.pid,
        platform: this.platform,
        state: this.state,
        pid: this.pid,
        startedAt: this.startedAt,
        lastExit: this.lastExit,
        lastError: this.lastError,
        handoverRetries: this.handoverRetries,
        crashAttempts: this.crashAttempts,
        binaryPath: this.paths.binaryPath,
        lockFile: this.paths.lockFile,
      };
      const tmp = `${statusFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, statusFile);
    } catch {
      /* status heartbeat is best-effort observability */
    }
  }

  _spawnWatcher(binaryPath) {
    this._clearRetryTimer();
    if (this.stopped) return { ok: true, state: "stopped" };
    if (this.child && this.state === "running") {
      return { ok: true, state: "running", pid: this.pid };
    }

    ensurePrivateDir(this.paths.stateDir);
    const args = buildWatcherArgs(this.options, this.paths.lockFile);
    let child;
    try {
      child = this.spawnFn(binaryPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.env,
      });
    } catch (err) {
      this.state = "error";
      this.lastError = err?.message || String(err);
      this._log("err", `failed to spawn watcher: ${this.lastError}`);
      this._writeStatus();
      return { ok: false, state: this.state, error: this.lastError };
    }

    this.child = child;
    this.pid = child.pid ?? null;
    this.state = "running";
    this.startedAt = new Date().toISOString();
    this.spawnEpochMs = Date.now();
    this.lastError = null;
    this._writeStatus();

    // Keep child.stdin open as kernel death-pact; swallow EPIPE if child exits quickly.
    child.stdin?.on("error", () => {});
    const attachLineReader = (stream, kind) => {
      if (!stream) return;
      let buf = "";
      stream.on("data", (chunk) => {
        buf += String(chunk);
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || "";
        for (const line of parts) {
          if (line.trim()) this._log(kind, line);
        }
      });
      stream.on("end", () => {
        if (buf.trim()) this._log(kind, buf);
        buf = "";
      });
    };
    attachLineReader(child.stdout, "out");
    attachLineReader(child.stderr, "err");

    let settled = false;
    const handleFailureBackoff = (code, signal, reason) => {
      if (settled || this.child !== child) return;
      settled = true;
      const runtimeMs = Date.now() - this.spawnEpochMs;
      this.child = null;
      this.pid = null;
      this.lastExit = { code, signal, at: new Date().toISOString(), runtimeMs };

      if (this.stopped) {
        this.state = "stopped";
        this._writeStatus();
        return;
      }

      if (code === EXIT_CODE_LOCK_BUSY) {
        this.state = "waiting-handover";
        this.handoverRetries += 1;
        if (!this._warnedHandover) {
          this._warnedHandover = true;
          this._log(
            "sys",
            `watcher lock held by previous host; retrying handover every ${this.handoverRetryMs}ms`
          );
        }
        this._writeStatus();
        this._scheduleRestart(binaryPath, this.handoverRetryMs);
        return;
      }

      if (runtimeMs >= this.stableRunMs) {
        this.crashAttempts = 0;
        this._warnedHandover = false;
      }

      this.crashAttempts += 1;
      const delayMs = Math.min(
        this.maxBackoffMs,
        this.baseBackoffMs * Math.pow(2, Math.min(this.crashAttempts - 1, 4))
      );
      this.state = "backing-off";
      this._log("err", `${reason}; restarting in ${delayMs}ms`);
      this._writeStatus();
      this._scheduleRestart(binaryPath, delayMs);
    };

    child.on("error", (err) => {
      if (this.child !== child) return;
      this.lastError = err?.message || String(err);
      handleFailureBackoff(null, null, `watcher process error: ${this.lastError}`);
    });

    child.on("exit", (code, signal) => {
      handleFailureBackoff(
        code,
        signal,
        `watcher exited unexpectedly (code=${code}, signal=${signal}, ran=${Date.now() - this.spawnEpochMs}ms)`
      );
    });

    return { ok: true, state: "running", pid: this.pid };
  }

  _scheduleRestart(binaryPath, delayMs) {
    this._clearRetryTimer();
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      this._spawnWatcher(binaryPath);
    }, delayMs);
    // Never prevent Magpie's host.js from exiting cleanly during reload/shutdown.
    this.retryTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    this._clearRetryTimer();
    if (this._buildAbort) {
      try {
        this._buildAbort.abort();
      } catch {
        /* ignore */
      }
      this._buildAbort = null;
    }
    const prev = this.child;
    this.child = null;
    this.pid = null;
    this.state = "stopped";
    this._writeStatus();
    if (prev) {
      try {
        prev.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        prev.kill("SIGTERM");
      } catch {
        /* already exited */
      }
    }
    return { ok: true, state: "stopped", previousChild: prev };
  }

  getState() {
    return {
      platform: this.platform,
      state: this.state,
      pid: this.pid,
      startedAt: this.startedAt,
      lastExit: this.lastExit,
      lastError: this.lastError,
      handoverRetries: this.handoverRetries,
      crashAttempts: this.crashAttempts,
      binaryPath: this.paths.binaryPath,
      lockFile: this.paths.lockFile,
      logs: this.logs.slice(-50),
    };
  }
}

export function runOnceSync({ dryRun = false, options = {}, env = process.env } = {}) {
  if (process.platform !== "darwin") {
    return { ok: false, skipped: true, output: "non-macOS platform" };
  }
  const paths = resolvePaths(options, env);
  if (!existsSync(paths.binaryPath)) {
    throw new Error(`Native binary not built yet: ${paths.binaryPath}. Run build first.`);
  }
  const args = ["--once"];
  if (dryRun) args.push("--dry-run");
  const out = execFileSync(paths.binaryPath, args, {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: true, output: out.trim() };
}
