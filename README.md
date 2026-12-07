<div align="center">
  <img src="./build/icon.png" alt="ViewLog" width="76" height="76" />
  <h1>ViewLog</h1>
  <p>
    <strong>A read-only desktop SSH log viewer with a built-in local MCP server for debugging with AI.</strong>
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-1f2328" alt="Platform: macOS, Windows, and Linux" />
    <img src="https://img.shields.io/badge/SSH-read--only-2ea043" alt="Read-only SSH" />
    <img src="https://img.shields.io/badge/MCP-local%20read--only-0969da" alt="Local Read-Only MCP" />
    <img src="https://img.shields.io/badge/license-MIT-5865f2" alt="License: MIT" />
  </p>
  <p>
    <a href="https://viewlog.reedzhen.workers.dev">Website</a> · <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
</div>

<p align="center">
  <img src="./docs/images/workspace.png" alt="ViewLog workspace with date/directory grouping, timeline sparkline, dynamic field stats, time jump, inline Base64 folding, and foldable stack traces" width="100%" />
</p>

## Why ViewLog

ViewLog is a fast, read-only desktop log viewer: no ELK stack and no remote agents -- connect over SSH to open 100MB+ log files and `.gz` archives with structured parsing and fast search (local files are supported too).

When debugging production issues with AI, letting AI SSH directly into servers gets awkward: you don't want to hand over raw shell access, 100MB+ logs and repeated errors quickly blow up the context window and burn tokens, and looped `grep` queries can put load on production. ViewLog clusters errors and extracts traces locally first, then exposes them to Claude Code, Codex, or Antigravity over a local `127.0.0.1` read-only MCP server with redaction and rate limiting. Once AI narrows down the cause, you can verify in the UI, watch for recurrences, and click stack traces to jump straight into your IDE.

## Features

### Large-File Viewing & Cross-File Search

Open 100MB+ logs and `.gz` archives directly, grouped by date or directory, with levels, fields, and multiline stack traces parsed cleanly. Search across directories and files with keywords, `level:` filters, exclusions, and regex, jump back to surrounding lines, and click stack frames to open VS Code, JetBrains IDEs, or Zed at the exact line.

<p align="center">
  <img src="./docs/images/global-search.png" alt="Cross-file global search drawer with multi-file and .gz archive matching, file filtering, and keyword highlights" width="100%" />
</p>

### Local Read-Only MCP

Enable the server and paste the generated setup prompt into Claude Code, Codex, or Antigravity. Includes starter prompts for daily triage, top errors, trace lookup, and release checks, with automatic redaction (keys, tokens, phone numbers, IPs) and per-minute rate limiting.

<p align="center">
  <img src="./docs/images/mcp-guide.png" alt="Local read-only MCP server settings panel with 3-step setup guide and AI debugging workflows" width="100%" />
</p>

### Error Clustering & Compare Yesterday

Groups noisy repeated errors together and highlights what is new or spiking compared to yesterday. Copy a redacted error brief for AI, or turn on Watch to catch recurrences after a deploy.

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="Issues drawer with root-cause clustering, Compare Yesterday diff, Watch, and Copy for AI" width="100%" />
</p>

### Cross-File Trace Timeline

Click a `traceId` to stitch the same request across Nginx, API, and error logs in time order, making it easy to see which step failed first.

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="Cross-file trace timeline correlating API, Nginx access, and error logs" width="100%" />
</p>

## Download

Download the latest build from the [Website](https://viewlog.reedzhen.workers.dev) or [GitHub Releases](https://github.com/reedzhen/view-log/releases/latest) (macOS `arm64` `.dmg`, Windows `x64` installer, Linux `x64` `.deb` / `.AppImage`).

> [!NOTE]
> On macOS, if blocked on first launch, right-click -> **Open** or run: `xattr -dr com.apple.quarantine /Applications/ViewLog.app`

## Development

Requires **Node.js 20+** and **pnpm**.

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>Packaging</summary>

```bash
pnpm package:mac       # macOS .app
pnpm package:mac:dmg   # macOS .dmg
pnpm package:win       # Windows x64 installer (works on macOS too)
pnpm package:linux     # Linux x64 .deb & .AppImage (run on Linux / CI)
pnpm package:all       # Both macOS and Windows x64
```

</details>

## License

[MIT](./LICENSE)
