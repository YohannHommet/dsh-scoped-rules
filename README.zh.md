# dsh-scoped-rules

[English](README.md)

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）智能体提供按路径生效的 Markdown 规则。

把 Markdown 文件放进 `.agents/rules/` 文件夹：可以放在主目录、某个项目中，或放在包含多个项目的上层文件夹中。每个智能体（包括子智能体）都会获得其工作目录所在文件夹的规则。frontmatter 中带有 `paths:` 通配符的规则，只有在智能体读取、写入或编辑了匹配的文件之后才会加载；例如 Go 代码规范，在智能体打开 Go 代码之前不会进入上下文。

DSH 已经会加载 `AGENTS.md` 和 `CLAUDE.md`。本插件补充按主题、按文件类型拆分的规则，与其他工具中的 `.claude/rules/`、`.cursor/rules/` 用法相同。

![DSH headless 运行示例：始终生效的规则先加载，读取 .go 文件后再加载 Go 规则](docs/screenshot-headless.png)

## 安装

```sh
dsh plugin add dsh-scoped-rules
```

加上 `--profile <name>` 可安装到默认配置以外的 profile。

需要 DSH 0.2.2-rc.5 或更高版本。插件只读取规则文件：不会额外发起模型请求、网络请求，也不会写文件。

## 编写规则

没有 frontmatter 的规则始终生效：

```markdown
# 工作流程

在宣布任务完成之前，先运行相关范围内的测试。
```

带 `paths:` 的规则，在被访问的文件匹配其中某个通配符后生效：

```markdown
---
paths:
  - "**/*.go"
  - "**/go.mod"
---
# Go

使用 gofmt 格式化。用 %w 包装错误。
```

`paths:` 支持 YAML 列表、行内列表（`paths: ["src/**", "*.ts"]`）或单个字符串，`globs:` 的写法相同。通配符匹配的是被访问文件相对于规则文件夹所属目录的路径，使用 Node 的 [`path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern)。

规则文件可以放在子文件夹中（`go/style.md`），也可以是符号链接。名称以 `.` 或 `_` 开头的文件和文件夹会被跳过，因此可以用 `_drafts/` 存放草稿。

## 规则来源

| 规则文件夹 | 加载时机 |
|---|---|
| `~/.agents/rules/` | 始终 |
| 工作目录及其每一级父目录下的 `.agents/rules/` | 始终 |
| 工作目录与被访问文件之间各目录下的 `.agents/rules/` | 智能体访问其下的文件之后 |

例如智能体在 `~/code/shop` 中工作，并读取了 `~/code/shop/api/handler.go`：

- `~/.agents/rules/`：你的个人规则。
- `~/code/.agents/rules/`：`~/code` 下所有项目共享的规则。
- `~/code/shop/.agents/rules/`：项目规则。
- `~/code/shop/api/.agents/rules/`：读取之后加载，即项目中这一部分的规则。

在这些文件夹中，没有 `paths:` 的规则在第一步加载，带 `paths:` 的规则在匹配的访问之后的第一步加载。范围最大的文件夹排在最前，因此更具体的规则排在后面并优先。

## 加载时机

- 在智能体第一次请求模型之前加载；之后每一步若有新规则适用，再加载。
- 每条规则在一个会话中只加载一次。规则文件变更后会重新加载，并标记为已更新。
- 会话日志记录已加载的规则，恢复（resume）和分叉（fork）会保留这份记录。如果上下文压缩丢弃了已注入的规则，下一步会重新加载。
- 只有 `read`、`write`、`edit` 工具算作访问。通过 shell 命令（`cat`、`sed`）访问的文件不会触发带 `paths:` 的规则。

## 配置

可在插件设置中修改，或在 profile 的 `cordis.patch.yml` 中修改 `scoped-rules` 这一行。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `rulesDir` | `.agents/rules` | 规则文件夹名称，相对于其所属目录。设为 `.claude/rules` 可复用 Claude Code 的规则。 |
| `maxBytes` | `32768` | 单条注入消息的字节上限。超出的规则只列出名称，不内联正文。 |
| `maxFileBytes` | `16384` | 可加载的单个规则文件的最大字节数。更大的文件只列出名称。 |
| `exclude` | `[]` | 相对于规则文件夹的通配符，匹配的文件永不加载，例如 `["drafts/**"]`。 |
| `outsideWorkspace` | `false` | 同时加载工作目录之外的被访问文件上层的规则文件夹。 |

放不下的规则会列在一条简短的提示中，智能体可自行读取该文件。

## 信任

规则就是给智能体的指令。请像对待 `AGENTS.md` 一样对待规则文件夹：在一个不是你编写的仓库中工作之前，先读一读它的规则。

默认 `outsideWorkspace: false` 时，只加载工作目录的上层文件夹，以及工作目录与被访问文件之间的文件夹。读取磁盘上其他位置的某个克隆仓库中的一个文件，不会注入该仓库的规则。当一个智能体从共同的父目录出发、跨多个你自己的项目工作时，可以开启 `outsideWorkspace`。

规则文本无法关闭其所在的提醒框：规则正文、通配符或路径中的 `</system-reminder>` 都会被转义。

## 开销

- 上下文：每条已加载的规则只进入上下文一次，每一步受 `maxBytes` 限制。
- 时间：每一步会列出规则文件夹，并检查每个规则文件的大小和修改时间；未变更的文件不会重复读取。在 Linux 上实测：4 个规则文件约 3 毫秒/步，51 个约 9 毫秒/步。

## 错误

无法读取的规则文件夹或规则文件会被跳过，并在 DSH 日志中报告一次（`scoped-rules: skipped <path>: <reason>`），其他规则照常加载。如果无法解析工作目录，这一步不加载新规则，被访问的文件会在下一步重试。插件不会阻塞智能体。

## 开发

```sh
pnpm install
pnpm test
```

需要 Node 24.22.3 或更高版本（或 26.13.1 或更高版本），与 DSH 支持的版本一致。测试在临时文件夹上运行规则引擎，并用模拟的 Cordis 上下文运行插件入口。

在 DSH 中试用本地检出：**Plugins** > **Add plugin**，填入检出目录的绝对路径。

## 许可证

[MIT](LICENSE)
