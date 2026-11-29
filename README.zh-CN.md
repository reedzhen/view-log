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

## 核心功能

- **零部署直连 SSH 与本地文件** -- 支持密码、私钥、跳板机（ProxyJump）、导入 `~/.ssh/config`，或直接拖入 `.log` / `.gz` 文件与目录临时打开。
- **快速检索与过滤** -- 支持正则、日志级别、`-排除词` 过滤与点击式时间分布条，兼容 Java、Go、Node.js、Python、PHP、C#、JSONL、`logfmt`、Nginx / Apache 访问日志及 `.gz` 归档。
- **实时追踪与命中提醒** -- 实时 `tail -F` 查看日志流，命中指定级别或关键词时触发系统通知，并可选开启日志提示音。
- **点堆栈直跳本地 IDE** -- 关联本地代码目录后，点击堆栈即可打开 Cursor、VS Code、JetBrains IDE、Zed 或自定义 URL 模板对应行。
- **划选即解码** -- 鼠标划选 JWT、Unix 时间戳、URL 编码或 Base64 即可就地离线解码，无需粘贴到外部网页。
- **脱敏复制给 AI 与本地 MCP** -- 一键脱敏「复制给 AI」（日志 + 本地源码片段），也可按需开启本地只读 **MCP 服务**（仅监听 `127.0.0.1`），内置 Cursor / Antigravity（通用 JSON）、Claude Code、Codex（TOML）与 VS Code 配置片段。
- **双语与多主题** -- 中英文即时切换，内置 12 套主题并支持跟随系统 / 浅色 / 深色模式。

### 异常汇总与监听复发

按错误类型自动合并刷屏的 `ERRO` / `WARN` 日志，支持对比昨日标出新增与增减次数，点击 **监听复发** 可直接切入实时追踪并监听同类错误。

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="异常汇总抽屉：按错误类型聚类、对比昨日标出新增与增减次数、支持监听复发与复制给 AI" width="100%" />
</p>

### 跨文件 Trace 追踪

点击任意 `{traceId}`，自动从当天所有日志文件（API、Nginx 访问日志、错误日志）中按时间顺序拼出完整请求链路。

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="跨文件 Trace 追踪抽屉：按时间顺序关联 API 日志、Nginx 访问日志与错误日志" width="100%" />
</p>

## 生产环境安全设计

- **严格只读与目录边界防护** -- 仅执行 `find`、`stat`、`tail`、`rg`/`grep`、`sed`、`wc`、`gzip -dc` 等只读命令，绝不写文件或安装 Agent；全链路校验目录边界并拦截软链越界。
- **低配服务器保护** -- 自动启用 `ionice` / `nice` 降优与单核 `rg --no-mmap`，新查询自动中止旧命令，并对 `.gz` 解压与缓冲设硬上限。
- **空闲自动断开** -- 默认空闲 15 分钟自动释放 SSH 连接，页面已加载日志保留显示，随时一键重连。
- **本地加密与脱敏** -- 密码存系统钥匙串（macOS 钥匙串 / Windows DPAPI / Linux 密钥环），主机指纹采用 TOFU `SHA256` 校验，复制与 AI 导出均支持自动脱敏。

## 下载使用

前往项目 [Releases](https://github.com/reedzhen/view-log/releases/latest) 页面下载对应安装包：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **macOS**（`arm64`） | `ViewLog-<ver>-mac-arm64.dmg` | 打开后拖入 Applications |
| **Windows**（`x64` 安装版） | `ViewLog-<ver>-win-x64-setup.exe` | 标准安装向导 |
| **Windows**（`x64` 绿色便携版） | `ViewLog-<ver>-win-x64-portable.exe` | 单文件免安装，配置存于同级 `data\` |
| **Linux**（`x64` `.deb`） | `ViewLog-<ver>-linux-amd64.deb` | Ubuntu / Debian / Linux Mint（Ubuntu 24.04+ 首选） |
| **Linux**（`x64` AppImage） | `ViewLog-<ver>-linux-x86_64.AppImage` | 其他桌面发行版通用单文件（`chmod +x` 后运行） |

> [!NOTE]
> 发布包暂未代码签名。macOS 首次打开若提示无法验证开发者，右键 `ViewLog.app` 选择「打开」，或执行 `xattr -dr com.apple.quarantine /Applications/ViewLog.app`。Ubuntu 24.04+ 受 AppArmor 沙箱限制，建议优先安装 `.deb`。

## 本地开发

环境要求：**Node.js 20+** 与 **pnpm**。

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>打包命令与快捷键</summary>

```bash
pnpm package:mac       # 打包 macOS .app
pnpm package:mac:dmg   # 打包 macOS .dmg
pnpm package:win       # 打包 Windows x64 安装版与便携版（macOS 也可直接交叉打包）
pnpm package:linux     # 打包 Linux x64 .deb 与 .AppImage（在 Linux 或 CI ubuntu-latest 执行）
pnpm package:all       # 同时打包 macOS 与 Windows x64
```

| 快捷键 | 作用 |
| :--- | :--- |
| `Cmd / Ctrl + F` 或 `/` | 聚焦搜索框 |
| `Esc` | 清空搜索 / 关闭抽屉 |
| `Cmd / Ctrl + R` | 刷新日志 |
| `Cmd / Ctrl + ,` | 打开设置 |

</details>

## 开源协议

[MIT](./LICENSE)
