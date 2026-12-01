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

## Why ViewLog

- **Zero-install & read-only** -- Connect over SSH or drop in local logs with no remote agents and zero writes to production.
- **Cross-file global search** -- Search across directories, dates, and `.gz` archives in one shot, and jump straight to the matching line.
- **Issue clustering & trace timeline** -- Group repetitive errors, compare with yesterday, and follow any `traceId` across files in order.
- **Faster daily debugging** -- Live `tail -F` alerts, click stack traces to open your local IDE, and select-to-decode JWTs or timestamps offline.
- **AI-ready with redaction** -- One-click redacted Copy for AI, plus a local read-only MCP server for Cursor, Claude Code, and Codex.

## Preview

### Cross-File Global Search

Search across dates, files, and `.gz` archives in one shot, and jump straight to the source line.

<p align="center">
  <img src="./docs/images/global-search.png" alt="Cross-file global search drawer with multi-file and .gz archive matching, file filtering, and keyword highlights" width="100%" />
</p>

### Issues & Regression Watch

Cluster noisy errors, spot changes vs. yesterday, and watch for recurrences in one click.

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="Issues drawer with root-cause clustering, Compare Yesterday diff, Watch, and Copy for AI" width="100%" />
</p>

### Cross-File Trace Timeline

Click any `traceId` to stitch matching lines across same-day files into one chronological timeline.

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="Cross-file trace timeline correlating API, Nginx access, and error logs" width="100%" />
</p>

## Download

Get the latest build from [Releases](https://github.com/reedzhen/view-log/releases/latest):

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **macOS** (`arm64`) | `ViewLog-<ver>-mac-arm64.dmg` | Drag `ViewLog.app` to Applications; supports in-app DMG download with `SHA256` verification |
| **Windows** (`x64`) | `setup.exe` / `portable.exe` | Installer supports in-app auto-update; portable opens GitHub Releases |
| **Linux** (`x64`) | `.deb` / `.AppImage` | Prefer `.deb` on Ubuntu 24.04+ (manual download); `.AppImage` supports in-app auto-update |

> [!NOTE]
> Binaries are not yet code-signed. On macOS, right-click `ViewLog.app` -> **Open**, or run `xattr -dr com.apple.quarantine /Applications/ViewLog.app`.

## Development

Requires **Node.js 20+** and **pnpm**.

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>More Details, Shortcuts & Packaging</summary>

- **Connections & formats**: SSH password, key, ProxyJump, `~/.ssh/config`, and local drag-and-drop. Supports Java, Go, Node.js, Python, PHP, C#, JSONL, `logfmt`, Nginx/Apache access logs, and `.gz` archives. Includes English / 简体中文 UI and 12 light/dark themes.
- **Safety & resource guards**: Strictly read-only remote commands with path/symlink confinement, low-priority throttling, single-concurrency protection, and 15-minute idle auto-disconnect. Credentials stay in the OS keychain, host keys use TOFU `SHA256`, and MCP binds strictly to `127.0.0.1`.
- **IDE jump**: Supports Cursor, VS Code, JetBrains IDEs, Zed, and custom URL templates.

| Shortcut | Action |
| :--- | :--- |
| `Cmd / Ctrl + F` or `/` | Focus file search |
| `Cmd / Ctrl + Shift + F` | Cross-file global search |
| `Esc` | Clear search / close drawer |
| `Cmd / Ctrl + R` | Refresh logs |
| `Cmd / Ctrl + ,` | Open Settings |

```bash
pnpm package:mac       # macOS .app
pnpm package:mac:dmg   # macOS .dmg
pnpm package:win       # Windows x64 installer & portable exe (works on macOS too)
pnpm package:linux     # Linux x64 .deb & .AppImage (run on Linux / CI)
pnpm package:all       # Both macOS and Windows x64
```

</details>

## License

[MIT](./LICENSE)
