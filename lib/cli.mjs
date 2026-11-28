#!/usr/bin/env node
// Standalone diagnostic & build CLI for magpie-herdr-lock-screen-detach.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { ensureNativeBinary, resolvePaths } from "./supervisor.mjs";

const cmd = process.argv[2] || "status";

function printHelp() {
  console.log(`magpie-herdr-lock-screen-detach CLI

Usage: magpie-herdr-lock-screen-detach <command>

Commands:
  status      Show binary path, lock holder metadata, and dry-run match preview
  build       Compile (or verify cached) pure Foundation+IOKit watcher binary
  dry-run     Print local GUI herdr clients that would be detached (no SIGTERM)
  run-once    Detach local GUI herdr clients immediately
  self-test   Run native Swift classifier, kernel & ancestor unit tests
  help        Show this message`);
}

async function main() {
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (process.platform !== "darwin") {
    console.log(`[herdr-lock-screen-detach] non-macOS platform (${process.platform}); nothing to run.`);
    return;
  }

  const paths = resolvePaths();

  if (cmd === "build") {
    const force = process.argv.includes("--force");
    const res = await ensureNativeBinary({ ...paths, force });
    console.log(`${res.built ? "built" : "cached"}: ${res.binaryPath}`);
    return;
  }

  if (cmd === "self-test") {
    const { binaryPath } = await ensureNativeBinary(paths);
    const out = execFileSync(binaryPath, ["--self-test"], { encoding: "utf8" });
    process.stdout.write(out);
    return;
  }

  if (cmd === "dry-run" || cmd === "run-once") {
    const { binaryPath } = await ensureNativeBinary(paths);
    const args = cmd === "dry-run" ? ["--once", "--dry-run"] : ["--once"];
    const out = execFileSync(binaryPath, args, { encoding: "utf8" });
    process.stdout.write(out);
    return;
  }

  if (cmd === "status") {
    console.log(`binary: ${paths.binaryPath} (${existsSync(paths.binaryPath) ? "ready" : "not built"})`);
    console.log(`lock:   ${paths.lockFile} (${existsSync(paths.lockFile) ? "present" : "absent"})`);
    if (existsSync(paths.lockFile)) {
      const meta = readFileSync(paths.lockFile, "utf8").trim().replace(/\n/g, ", ");
      if (meta) console.log(`holder: ${meta}`);
    }
    if (existsSync(paths.binaryPath)) {
      const out = execFileSync(paths.binaryPath, ["--once", "--dry-run"], { encoding: "utf8" }).trim();
      console.log(`probe:  ${out}`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(2);
}

main().catch((err) => {
  console.error(`[herdr-lock-screen-detach] ${err?.message || err}`);
  process.exit(1);
});
