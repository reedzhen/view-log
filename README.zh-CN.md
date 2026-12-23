<div align="center">
  <img src="./build/icon.png" alt="ViewLog" width="76" height="76" />
  <h1>ViewLog</h1>
  <p>
    <strong>只读的 SSH 日志查看桌面端，支持通过本机 MCP 配合 AI 查 Bug。</strong>
  </p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-1f2328" alt="支持 macOS、Windows 与 Linux" />
    <img src="https://img.shields.io/badge/SSH-%E5%8F%AA%E8%AF%BB%E6%A8%A1%E5%BC%8F-2ea043" alt="只读 SSH" />
    <img src="https://img.shields.io/badge/MCP-%E6%9C%AC%E6%9C%BA%E5%8F%AA%E8%AF%BB-0969da" alt="本机只读 MCP" />
    <img src="https://img.shields.io/badge/license-MIT-5865f2" alt="MIT 开源协议" />
  </p>
  <p>
    <a href="https://viewlog.reedzhen.workers.dev">官网</a> · <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
</div>

<p align="center">
  <a href="https://github.com/user-attachments/assets/3769742c-7d93-4e6c-9a1f-b5eccbd605d0">
    <img src="./docs/images/demo-poster.png" alt="点击观看 ViewLog 18 秒产品演示视频" width="100%" />
  </a>
</p>

## 为什么做这个工具

ViewLog 是一个顺手的只读日志查看器：不用搭 ELK，也不用在服务器装 Agent，连上 SSH 就能直接打开上百 MB 的日志和 `.gz` 归档，结构化展示堆栈和字段，快速定位问题（也支持直接拖入本地日志查看）。

平时用 AI 一起查线上 Bug 时，直接让 AI 连 SSH 查日志其实挺麻烦：生产环境不放心给 AI 开 Shell 权限，几百 MB 的日志和刷屏报错很容易撑爆上下文、白烧 Token，反复 `grep` 还有把机器负载打高的风险。ViewLog 会先在本地把报错聚类去重、抽好链路，再通过本机 `127.0.0.1` 只读 MCP（默认脱敏、带频率保护）提供给 Claude Code、Codex、Antigravity 等工具；AI 定位完，你可以直接在界面里核对现场、盯复发，点堆栈跳回本地 IDE 改代码。

## 主要功能

### 大文件查看与跨文件搜索

直接打开上百 MB 的日志和 `.gz` 归档，按日期或目录自动分组，把日志级别、字段和多行堆栈拆清楚。支持跨目录、跨文件快速搜索关键字（含 `level:` 筛选、排除词和正则），点中结果直接跳回上下文，点堆栈可跳到本地 VS Code、JetBrains IDE 或 Zed 的对应行。

<p align="center">
  <img src="./docs/images/global-search.png" alt="跨文件全局搜索抽屉：支持多文件与 .gz 归档检索、按文件筛选及关键词高亮" width="100%" />
</p>

### 本机只读 MCP

开启服务后，把生成的配置提示词粘给 Claude Code、Codex 或 Antigravity 就能接上。自带每日巡检、高频报错排查、Trace 追踪和发版回归几个常用提示词，输出默认隐藏密钥、Token、手机号和 IP，也带每分钟请求限流。

<p align="center">
  <img src="./docs/images/mcp-guide.png" alt="本机只读 MCP 设置面板：开启服务、复制配置提示词与常用排障场景" width="100%" />
</p>

### 异常聚类与昨日对比

把刷屏的同类报错合并到一起，和昨天对比标出新增或变多的异常。可以直接复制脱敏后的报错摘要发给 AI，也能开启监听盯住发版后有没有复发。

<p align="center">
  <img src="./docs/images/issue-summary.png" alt="异常汇总抽屉：按错误类型聚类、对比昨日标出新增与增减次数、支持监听复发与复制给 AI" width="100%" />
</p>

### 跨文件 Trace 追踪

点一下日志里的 `traceId`，把当天散落在 Nginx、API 和错误日志里的同一请求按时间拼起来，方便顺着查是哪一步先出的错。

<p align="center">
  <img src="./docs/images/trace-timeline.png" alt="跨文件 Trace 追踪抽屉：按时间顺序关联 API 日志、Nginx 访问日志与错误日志" width="100%" />
</p>

## 下载使用

前往 [官网](https://viewlog.reedzhen.workers.dev) 或 [GitHub Releases](https://github.com/reedzhen/view-log/releases/latest) 下载对应安装包（支持 macOS `arm64` `.dmg`、Windows `x64` 安装包、Linux `x64` `.deb` / `.AppImage`）。

> [!NOTE]
> macOS 首次打开若被拦截，右键打开或执行：`xattr -dr com.apple.quarantine /Applications/ViewLog.app`

## 本地开发

环境要求：**Node.js 20+** 与 **pnpm**。

```bash
pnpm install
pnpm dev
pnpm typecheck && pnpm test
pnpm build
```

<details>
<summary>打包命令</summary>

```bash
pnpm package:mac       # 打包 macOS .app
pnpm package:mac:dmg   # 打包 macOS .dmg
pnpm package:win       # 打包 Windows x64 安装包（macOS 也可交叉打包）
pnpm package:linux     # 打包 Linux x64 .deb 与 .AppImage（Linux / CI 执行）
pnpm package:all       # 同时打包 macOS 与 Windows x64
```

</details>

## 开源协议

[MIT](./LICENSE)
