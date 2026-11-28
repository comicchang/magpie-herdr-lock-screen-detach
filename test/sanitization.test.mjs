import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const IGNORED_DIRS = new Set([".git", "node_modules", ".envs", ".cache"]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".wasm",
  ".exe",
  ".dylib",
  ".so",
  ".bin",
]);

const ALLOWED_BINARIES = new Set([]);

// Constructed dynamically so this guardrail file never embeds literal private identifiers.
const FORBIDDEN_TOKENS = [
  ["mi", "fy"].join(""),
  ["a6", "api"].join(""),
  ["oo", "xx"].join(""),
  ["xiao", "mi"].join(""),
  ["mi", "ui"].join(""),
  ["dot", "ai"].join(""),
  ["43", "352"].join(""),
  ["china", "zp"].join(""),
  ["comic", "chang"].join(""),
];

const FORBIDDEN_PATH_PATTERNS = [
  new RegExp(["/", "Users", "/"].join("")),
  new RegExp(["/", "home", "/"].join("")),
  new RegExp(["Drop", "box", "/"].join("")),
  new RegExp(["192", "\\.", "168", "\\."].join("")),
  /sk-[A-Za-z0-9]{20,}/,
];

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const rel = relative(REPO_ROOT, full).replace(/\\/g, "/");
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, out);
    } else if (st.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

describe("open-source sanitization & binary allowlist guardrails", () => {
  test("contains zero private tokens, personal paths, or internal IPs", () => {
    const violations = [];
    for (const { full, rel } of walkFiles(REPO_ROOT)) {
      const ext = extname(rel).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;
      const content = readFileSync(full, "utf8");
      const lower = content.toLowerCase();

      for (const token of FORBIDDEN_TOKENS) {
        if (lower.includes(token)) {
          violations.push(`${rel}: forbidden token matched (${token.slice(0, 2)}***)`);
        }
      }
      for (const re of FORBIDDEN_PATH_PATTERNS) {
        if (re.test(content)) {
          violations.push(`${rel}: forbidden path/secret pattern matched (${re.source})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("contains zero unapproved binary files", () => {
    const disallowed = [];
    for (const { rel } of walkFiles(REPO_ROOT)) {
      const ext = extname(rel).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext) && !ALLOWED_BINARIES.has(rel)) {
        disallowed.push(rel);
      }
    }
    expect(disallowed).toEqual([]);
  });

  test("package.json declares zero dependencies and index.mjs exposes no auth hook or signal trap", async () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.license).toBe("MIT");
    expect(Object.keys(pkg.dependencies || {})).toEqual([]);
    expect(Object.keys(pkg.devDependencies || {})).toEqual([]);
    expect(pkg.magpie?.name).toBe("Herdr Lock Screen Detach");

    const indexSrc = readFileSync(join(REPO_ROOT, "index.mjs"), "utf8");
    expect(/\bauth\s*:/.test(indexSrc)).toBe(false);
    expect(/process\.(on|once)\(\s*["']SIG(TERM|INT)["']/.test(indexSrc)).toBe(false);
    const { default: plugin } = await import("../index.mjs");
    expect(plugin.id).toBe("herdr-lock-screen-detach");
    expect(plugin.auth).toBeUndefined();
  });
});
