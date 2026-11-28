.PHONY: help check lint test test-native sanitization docs-check build dry-run

help: ## Show available targets
	@awk 'BEGIN {FS = ":.*##"} /^[a-zA-Z0-9_-]+:.*##/ {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

lint: ## Syntax-check all JavaScript/ESM files with Node
	@node --check index.mjs
	@node --check lib/supervisor.mjs
	@node --check lib/cli.mjs

test: ## Run supervisor & sanitization tests (cross-platform, zero network)
	@bun test test/supervisor.test.mjs test/sanitization.test.mjs

test-native: ## Compile and run macOS native Swift + O_NOFOLLOW + flock + SIGKILL tests
	@bun test test/native.test.mjs

sanitization: ## Run open-source sanitization & binary allowlist guardrails
	@bun test test/sanitization.test.mjs

docs-check: ## Validate SVG XML well-formedness and local Markdown links
	@python3 -c 'import os, re, sys, xml.etree.ElementTree as ET; \
	svgs = ["docs/assets/hero-banner.svg", "docs/assets/architecture.svg"]; \
	[ET.parse(s) for s in svgs]; \
	md = open("README.md", encoding="utf-8").read(); \
	links = re.findall(r"\[[^\]]+\]\(([^)#]+)\)|src=\"([^\"]+)\"", md); \
	missing = [t for a, b in links for t in (a or b,) if t and not t.startswith(("http://", "https://", "mailto:")) and not os.path.exists(t)]; \
	sys.exit("Missing README targets: " + ", ".join(missing)) if missing else print("docs-check OK (" + str(len(svgs)) + " SVGs & README links verified)")'

check: lint test test-native docs-check ## Run full verification suite (lint + tests + docs-check)
	@echo "[magpie-herdr-lock-screen-detach] All checks passed."

build: ## Compile or verify cached macOS native watcher binary
	@node lib/cli.mjs build

dry-run: ## Preview local GUI Herdr TUI clients that would be detached on Lock Screen
	@node lib/cli.mjs dry-run
