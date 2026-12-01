<div align="center">
  <img src="./build/icon.png" alt="ViewLog" width="76" height="76" />
  <h1>ViewLog</h1>
  <p>
    <strong>连上 SSH 就能查日志的轻量桌面工具，零服务端部署。</strong><br />
    无需搭建 ELK，告别手敲 <code>grep</code> 与 <code>tail</code>。
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-1f2328" alt="支持 macOS、Windows 与 Linux" />
    <img src="https://img.shields.io/badge/SSH-只读模式-2ea043" alt="只读 SSH" />
    <img src="https://img.shields.io/badge/license-MIT-5865f2" alt="MIT 开源协议" />
  </p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
</div>

<p align="center">
  <img src="./docs/images/workspace.png" alt="ViewLog 主界面：按日期或目录归类日志、时间分布条与可展开多行调用栈" width="100%" />
</p>

## 核心优势

- **零部署，只读安全** -- 直连 SSH 或拖入本地日志即看，不装 Agent、不写远端，安心查线上。
- **跨文件全局搜索** -- 跨目录、跨日期与 `.gz` 归档一键检索，点结果直跳源文件对应行。
- **异常汇总与 Trace 追踪** -- 自动聚类刷屏错误并对比昨日变化，点 `traceId` 还原跨文件完整时间线。
- **顺手的排障体验** -- 实时 `tail -F` 命中提醒、点堆栈直跳本地 IDE、划选即离线解码 JWT 与时间戳。
- **脱敏协作与 AI MCP** -- 一键脱敏复制给 AI，支持本地只读 MCP 直接对接 Cursor、Claude Code 与 Codex。

## 功能预览

### 跨文件全局搜索

一键跨日期、跨文件与 `.gz` 归档检索关键字，点击命中结果直跳源文件对应行。

<p align="center">
  <img src="./docs/images/global-search.png" alt="跨文件全局搜索抽屉：支持多文件与 .gz 归档检索、按文件筛选及关键词高亮" width="100%" />
</p>

### 异常汇总与监听复发

自动合并刷屏报错、对比昨日变化，一键监听同类错误复发。

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="异常汇总抽屉：按错误类型聚类、对比昨日标出新增与增减次数、支持监听复发与复制给 AI" width="100%" />
</p>

### 跨文件 Trace 追踪

点一下 `traceId`，把当天分散在多个文件里的同一请求按时间拼起来。

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="跨文件 Trace 追踪抽屉：按时间顺序关联 API 日志、Nginx 访问日志与错误日志" width="100%" />
</p>

## 下载使用

前往 [Releases](https://github.com/reedzhen/view-log/releases/latest) 下载对应安装包：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **macOS**（`arm64`） | `ViewLog-<ver>-mac-arm64.dmg` | 拖入 Applications 即可使用；支持应用内下载安装包并校验 `SHA256` 后自动打开 |
| **Windows**（`x64`） | `setup.exe` / `portable.exe` | 安装版支持应用内自动更新；绿色便携版保留浏览器下载 |
| **Linux**（`x64`） | `.deb` / `.AppImage` | Ubuntu 24.04+ 优先使用 `.deb`（浏览器下载）；`.AppImage` 支持应用内自动更新 |

> [!NOTE]
> 发布包暂未代码签名。macOS 首次打开若被拦截，右键 `ViewLog.app` 选择「打开」，或执行 `xattr -dr com.apple.quarantine /Applications/ViewLog.app`。

## 本地开发

环境要求：**Node.js 20+** 与 **pnpm**。

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>更多特性、快捷键与打包命令</summary>

- **连接与格式**：支持 SSH 密码 / 私钥 / ProxyJump / `~/.ssh/config` 与本地目录拖拽；兼容 Java、Go、Node.js、Python、PHP、C#、JSONL、`logfmt`、Nginx / Apache 访问日志及 `.gz` 归档；内置中英文切换与 12 套浅/深色主题。
- **安全与资源保护**：远端仅执行只读命令并校验目录与软链边界；启用低优限流、单并发保护与空闲 15 分钟自动断开；凭据存系统钥匙串，主机指纹采用 TOFU `SHA256` 校验，MCP 仅监听 `127.0.0.1`。
- **本地 IDE 跳转**：支持 Cursor、VS Code、JetBrains IDE、Zed 与自定义 URL 模板。

| 快捷键 | 作用 |
| :--- | :--- |
| `Cmd / Ctrl + F` 或 `/` | 聚焦当前文件搜索 |
| `Cmd / Ctrl + Shift + F` | 跨文件全局搜索 |
| `Esc` | 清空搜索 / 关闭抽屉 |
| `Cmd / Ctrl + R` | 刷新日志 |
| `Cmd / Ctrl + ,` | 打开设置 |

```bash
pnpm package:mac       # 打包 macOS .app
pnpm package:mac:dmg   # 打包 macOS .dmg
pnpm package:win       # 打包 Windows x64 安装版与便携版（macOS 也可交叉打包）
pnpm package:linux     # 打包 Linux x64 .deb 与 .AppImage（Linux / CI 执行）
pnpm package:all       # 同时打包 macOS 与 Windows x64
```

</details>

## 开源协议

[MIT](./LICENSE)
