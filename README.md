<div align="center">
  <img src="./build/icon.png" alt="ViewLog" width="76" height="76" />
  <h1>ViewLog</h1>
  <p>
    <strong>A fast, read-only desktop log viewer for SSH servers and local files.</strong><br />
    No agents to install. No ELK to maintain.
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-1f2328" alt="Platform: macOS, Windows, and Linux" />
    <img src="https://img.shields.io/badge/SSH-read--only-2ea043" alt="Read-only SSH" />
    <img src="https://img.shields.io/badge/license-MIT-5865f2" alt="License: MIT" />
  </p>
  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
</div>

<p align="center">
  <img src="./docs/images/workspace.png" alt="ViewLog workspace with date or directory grouping, time distribution bar, and foldable stack traces" width="100%" />
</p>

## Features

- **Zero-install SSH & Local** -- Connect via password, SSH key, ProxyJump, or `~/.ssh/config`, or drag and drop any `.log`, `.gz` archive, or folder straight into the window.
- **Fast Search & Filtering** -- Search with regex, level filters, `-exclude` filters, and a clickable time distribution bar across Java, Go, Node.js, Python, PHP, C#, JSONL, `logfmt`, Nginx/Apache access logs, and `.gz` archives.
- **Live `tail -F` & Match Alerts** -- Stream logs in real time with desktop notifications on matched levels or keywords, plus optional subtle log audio.
- **Click Stack -> Open in IDE** -- Map a profile to your local repo and jump straight to the exact line in Cursor, VS Code, JetBrains IDEs, Zed, or a custom URL template.
- **Select-to-Decode** -- Highlight any JWT, Unix timestamp, URL-encoded text, or Base64 string to decode it offline in place.
- **Redacted Copy for AI & Local MCP** -- Click **Copy for AI** to copy redacted logs with local code snippets, or enable the opt-in local read-only **MCP Server** (`127.0.0.1`) with ready-to-copy snippets for Cursor / Antigravity (JSON), Claude Code, Codex (TOML), and VS Code.
- **Customizable UI** -- Instant English / 简体中文 switching and 12 built-in themes with System / Light / Dark modes.

### Issues & Regression Watch

Group repetitive `ERRO` and `WARN` logs by root cause, diff against yesterday (`NEW`, `+N` / `-N`), or click **Watch** to start live `tail -F` alerts for the same error.

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="Issues drawer with root-cause clustering, Compare Yesterday diff, Watch, and Copy for AI" width="100%" />
</p>

### Cross-File Trace Timeline

Click any `{traceId}` to stitch matching lines across all same-day files -- API, Nginx access, and error logs -- into a single chronological timeline.

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="Cross-file trace timeline correlating API, Nginx access, and error logs" width="100%" />
</p>

## Safe for Production

- **Strictly read-only & path-confined** -- Only runs standard POSIX read utilities (`find`, `stat`, `tail`, `rg`/`grep`, `sed`, `wc`, `gzip -dc`). Never writes files or installs agents on remote servers, and enforces directory boundary and symlink traversal guards.
- **Low-spec server friendly** -- Uses `ionice`/`nice`, single-core `rg --no-mmap`, auto-cancels stale queries, and enforces `.gz` / buffer memory limits.
- **Idle SSH auto-disconnect** -- Closes idle connections automatically (15 min default) while keeping loaded logs on screen.
- **Local & encrypted** -- Passwords live in your OS keychain (macOS Keychain / Windows DPAPI / Linux Keyring), host keys use TOFU `SHA256`, and exports redact secrets automatically.

## Download

Get the latest build from the [Releases](https://github.com/reedzhen/view-log/releases/latest) page:

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **macOS** (`arm64`) | `ViewLog-<ver>-mac-arm64.dmg` | Drag `ViewLog.app` to Applications |
| **Windows** (`x64` Installer) | `ViewLog-<ver>-win-x64-setup.exe` | Standard installer |
| **Windows** (`x64` Portable) | `ViewLog-<ver>-win-x64-portable.exe` | Single-file exe, config stored in sibling `data\` |
| **Linux** (`x64` `.deb`) | `ViewLog-<ver>-linux-amd64.deb` | Ubuntu, Debian, Linux Mint (recommended on Ubuntu 24.04+) |
| **Linux** (`x64` AppImage) | `ViewLog-<ver>-linux-x86_64.AppImage` | Portable for other desktop distros (`chmod +x` to run) |

> [!NOTE]
> Binaries are not yet code-signed. On macOS, right-click `ViewLog.app` -> **Open**, or run `xattr -dr com.apple.quarantine /Applications/ViewLog.app`. On Ubuntu 24.04+, prefer `.deb` over `.AppImage` due to AppArmor user-namespace restrictions.

## Development

Requires **Node.js 20+** and **pnpm**.

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>Packaging & Keyboard Shortcuts</summary>

```bash
pnpm package:mac       # macOS .app
pnpm package:mac:dmg   # macOS .dmg
pnpm package:win       # Windows x64 installer & portable exe (works on macOS too)
pnpm package:linux     # Linux x64 .deb & .AppImage (run on Linux / CI ubuntu-latest)
pnpm package:all       # Both macOS and Windows x64
```

| Shortcut | Action |
| :--- | :--- |
| `Cmd / Ctrl + F` or `/` | Focus search |
| `Esc` | Clear search / close drawer |
| `Cmd / Ctrl + R` | Refresh logs |
| `Cmd / Ctrl + ,` | Open Settings |

</details>

## License

[MIT](./LICENSE)
