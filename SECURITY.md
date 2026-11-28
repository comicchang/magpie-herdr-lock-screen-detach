# Security Policy

## Scope & Security Properties

- **Zero network access**: `magpie-herdr-lock-detach` makes no outbound network requests and opens no local listening sockets.
- **No credential hooks**: The plugin declares no `auth` hook and requests zero Magpie permissions (`"permissions": []`).
- **Same-UID process isolation**: The native watcher queries only processes owned by the current user (`ps -u <uid>`) and sends `SIGTERM` exclusively to matched local GUI `herdr` TUI processes.
- **Restricted lock file mode**: `watcher.lock` is created with `0600` permissions.

## Reporting a Vulnerability

If you discover a security issue (such as a process-matching bypass or unsafe file handling), please open a private security advisory on GitHub rather than posting exploit details in a public issue.
