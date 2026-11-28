# Security Policy

## Scope & Security Properties

- **Zero network access**: `magpie-herdr-lock-screen-detach` makes no outbound network requests and opens no local listening sockets.
- **No credential hooks**: The plugin declares no `auth` hook and requests zero Magpie permissions (`"permissions": []`).
- **Kernel-verified same-UID isolation**: The native watcher queries only processes owned by `getuid()` and re-verifies real vnode executable path (`proc_pidpath`), UID, and controlling TTY (`proc_pidinfo(PROC_PIDTBSDINFO)`) microseconds before calling `kill(pid, SIGTERM)`, preventing `argv[0]` spoofing and PID-reuse TOCTOU races.
- **Symlink-safe lock & state directory**: State directories are created with `0700` permissions and `watcher.lock` is opened with `O_NOFOLLOW | O_CLOEXEC` (`0600`).
- **Shared host signal integrity**: The plugin never traps `SIGTERM`/`SIGINT` on Magpie's shared `host.js` process.

## Reporting a Vulnerability

If you discover a security issue (such as a process-matching bypass or unsafe file handling), please open a private security advisory on GitHub rather than posting exploit details in a public issue.
