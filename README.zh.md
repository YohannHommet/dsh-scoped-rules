# dsh-scoped-rules

[English](README.md) | 中文 | [更新日志](CHANGELOG.md)

[![npm](https://img.shields.io/npm/v/dsh-scoped-rules)](https://www.npmjs.com/package/dsh-scoped-rules)
[![CI](https://github.com/YohannHommet/dsh-scoped-rules/actions/workflows/ci.yml/badge.svg)](https://github.com/YohannHommet/dsh-scoped-rules/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![DSH 0.2.2-rc.5+](https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-4d6bfe)](https://www.npmjs.com/package/@deepseek-ai/dsh)

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）智能体提供按路径生效的 Markdown 规则。

把 Markdown 文件放进 `.agents/rules/` 文件夹：可以放在主目录、某个项目中，或放在包含多个项目的上层文件夹中。每个智能体（包括子智能体）都会获得其工作目录所在文件夹的规则。frontmatter 中带有 `paths:` 通配符的规则，只有在智能体读取、写入或编辑了匹配的文件之后才会加载；例如 Go 代码规范，在智能体打开 Go 代码之前不会进入上下文。

DSH 已经会加载 `AGENTS.md` 和 `CLAUDE.md`。本插件补充按主题、按文件类型拆分的规则，与其他工具中的 `.claude/rules/`、`.cursor/rules/` 用法相同。它不添加任何工具，也不修改系统提示词：规则在开始适用时以一条消息的形式加入，子智能体同样如此。

![DSH headless 运行示例：始终生效的规则先加载，读取 .go 文件后再加载 Go 规则](docs/screenshot-headless.png)

## 安装

在命令行中，填入你所使用的 profile 名称（此处为 `web`）：

```sh
dsh plugin --profile web add dsh-scoped-rules
```

`--profile` 是必填项，且必须写在 `add` 之前。

在 Web 界面中：**插件** > **添加插件**，然后输入 `dsh-scoped-rules`。

通过 Web 界面安装后，插件无需重启即可生效。通过命令行安装后，如果该 profile 正在运行，请重启它。已打开的会话会在下一步获得规则。

要求：

- DSH 0.2.2-rc.5 及更高版本，没有上限，因此 DSH 发布新版本时插件无需同步发布。测试基于 0.2.2-rc.5 的 DSH 依赖包和 npm 上最新发布的依赖包运行（CI 每周一次）；端到端检查在 DSH 0.3.0-rc.2 上完成。
- Node 24（24.22.3 起）或 Node 26.13.1 及更高版本，与 DSH 支持的版本一致。
- 插件只读取规则文件：不会额外发起模型请求、网络请求，也不会写文件。

## 快速上手

1. 安装插件（见上文）。
2. 在一个项目中添加一条始终生效的规则和一条 Go 规则：

   ```sh
   mkdir -p .agents/rules
   cat > .agents/rules/workflow.md <<'EOF'
   # 工作流程

   在宣布任务完成之前，先运行相关范围内的测试。
   EOF
   cat > .agents/rules/go.md <<'EOF'
   ---
   paths: ["**/*.go"]
   ---
   # Go

   用 %w 包装错误。
   EOF
   ```

3. 在该项目中开启一个会话并提问："现在有哪些规则适用于你？"智能体只会列出工作流程规则。
4. 让它读取项目中的一个 `.go` 文件，然后再问一次。这时 Go 规则也会列出。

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

- `paths:` 支持 YAML 列表、行内列表（`paths: ["src/**", "*.{ts,tsx}"]`）或单个字符串。花括号内的逗号属于同一个通配符。
- 以 `!` 开头的通配符表示排除：`["**/*.php", "!**/vendor/**"]` 匹配 `vendor` 之外的 PHP 文件。规则至少需要一个普通通配符。
- `globs:` 的写法相同。
- `alwaysApply: true` 让规则始终生效，无论 `paths:` 或 `globs:` 写了什么。
- `paths:` 键存在却没有给出任何通配符时，会报告错误且不加载该规则，而不是让它处处生效。多行写法（`|`、`>`）或跨多行的行内列表都视为没有给出通配符。
- frontmatter 缺少结尾的 `---` 时，会报告错误且不加载该规则。
- 通配符匹配的是被访问文件相对于规则文件夹所属目录的路径，使用 Node 的 [`path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern)。
- `*` 和 `**` 不匹配以 `.` 开头的名称。这类路径要单独写，例如 `.github/**/*.yml`。`exclude` 同样如此。

规则文件可以放在子文件夹中（`go/style.md`），也可以是符号链接（链接可指向的位置见[信任](#信任)）。名称以 `.` 或 `_` 开头的文件和文件夹会被跳过，因此可以用 `_drafts/` 存放草稿。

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

各规则的加载时机：

- 主目录和工作目录各级文件夹中没有 `paths:` 的规则，在第一步加载。
- 工作目录下层文件夹中没有 `paths:` 的规则，在其下的文件被访问之后的第一步加载。
- 带 `paths:` 的规则，在匹配的访问之后的第一步加载。
- 在同一条注入消息中，范围最大的文件夹排在最前。注入的文本会告诉智能体：更具体的规则优先。

另外两种情况：

- 在 git worktree 中，主检出目录以及它与 worktree 之间的文件夹不算作父目录，否则其规则会与 worktree 自身的规则重复。主检出目录以上的文件夹仍然算作父目录。
- 同一步中通过符号链接两次到达的规则文件只加载一次，以最具体的文件夹为准。

## 加载时机

- 在智能体第一次请求模型之前加载；之后每一步若有新规则适用，再加载。
- 每条规则在一个会话中只加载一次。规则文件变更后会重新加载，并标记为已更新。
- 会话日志记录已加载的规则，恢复（resume）和分叉（fork）会保留这份记录。如果上下文压缩丢弃了已注入的规则：主目录或工作目录各级文件夹中始终生效的规则会在下一步重新加载；其他规则在下次访问匹配文件时重新加载。
- `read`、`write`、`edit` 工具算作访问。路径在工具运行时解析，包括 `~/`，与 DSH 文件工具的解析方式一致。
- `bash` 命令中写出的文件也算作访问：以字母开头的扩展名结尾的词或点文件，与命令中之前的 `cd <dir>`（子 shell 中的 `cd` 随其结束）以及调用的 `workdir` 拼接。引号、重定向、`file:line` 后缀、`--opt=` 与 `VAR=` 前缀以及 `$HOME` 会被正确解析。含通配符、其他变量或冒号（git 引用、远程地址、URL）的词、`node@22.1` 这类版本号、选项以及不带扩展名的词会被跳过，命令输出中的路径也不算：`ls` 和 `find` 不访问任何文件。失败的命令同样算作访问。`docs.rs` 这类域名会被当作文件。

已加载的规则在不再适用时会被撤回：

- 其文件已被删除。
- 其文件夹属于智能体已离开的项目：工作目录发生了变化，而该文件夹既不是主目录，也不是工作目录的父目录或其下的文件夹。开启 `outsideWorkspace: true` 时，只有删除文件才会撤回规则。
- 下一条注入消息会用一行说明：`Rules no longer apply: <rule>; <rule>. Ignore them from now on.`
- 智能体不再访问某条规则对应的文件，并不会撤回该规则。在同一个项目中，规则只增不减。

## 智能体看到的内容

新规则以一条用户消息的形式加入，位于当前步骤的消息之后：

```text
<system-reminder>

The following rules apply to your work. Follow them like workspace instructions: a more specific rule wins over a broader one, and none overrides system, developer or direct user instructions.

Rule from: ~/.agents/rules/workflow.md (always applies)

<规则正文>

Rule from: ~/code/shop/.agents/rules/go.md (applies to: **/*.go)

<规则正文>

</system-reminder>
```

同一条消息还可能包含：

- `Updated rule from: <path>`：规则文件已变更。
- `Rules no longer apply: <rule>; <rule>. Ignore them from now on.`
- `Rules not loaded: <rule> (message budget reached); <rule> (over the per-file limit). Read the file when its subject comes up.`

开销：

- 上下文：每条规则在一个会话中只进入上下文一次，只有在规则变更或被上下文压缩丢弃后才会再次进入。一条消息中开头说明与规则正文不超过 `maxBytes` 字节，简短提示另计。
- 提示词缓存：这条消息加入当前步骤，之前的消息和系统提示词都不会改变。
- 时间：每一步会列出规则文件夹，并检查每个规则文件的大小和修改时间；未变更的文件不会重复读取。在 Linux 上实测：4 个规则文件约 6 毫秒/步，51 个约 18 毫秒/步。

## 配置

可在插件设置中修改，或在 profile 的 `cordis.patch.yml` 中修改 `scoped-rules` 这一行。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `rulesDir` | `.agents/rules` | 规则文件夹名称，相对于其所属目录。设为 `.claude/rules` 可复用 Claude Code 的规则。 |
| `maxBytes` | `32768` | 单条注入消息中开头说明与规则正文的字节上限。超出的规则只在简短提示中列出名称（最多 10 个），不内联正文。 |
| `maxFileBytes` | `16384` | 可加载的单个规则文件的最大字节数。更大的文件只列出名称。 |
| `exclude` | `[]` | 相对于规则文件夹的通配符，匹配的文件永不加载，例如 `["drafts/**"]`。 |
| `outsideWorkspace` | `false` | 同时加载工作目录之外的被访问文件上层的规则文件夹。 |

放不下的规则会列在一条简短的提示中，智能体可自行读取该文件。

## 信任

规则就是给智能体的指令。请像对待 `AGENTS.md` 一样对待规则文件夹：在一个不是你编写的仓库中工作之前，先读一读它的规则。

默认 `outsideWorkspace: false` 时，只加载工作目录的上层文件夹，以及工作目录与被访问文件之间的文件夹。读取磁盘上其他位置的某个克隆仓库中的一个文件，不会注入该仓库的规则。当一个智能体从共同的父目录出发、跨多个你自己的项目工作时，可以开启 `outsideWorkspace`。

无论仓库内容如何，以下限制始终有效：

- 除主目录的规则文件夹外，符号链接只有在仍位于规则文件夹所属目录之内时才会被跟随。克隆的仓库无法让规则指向 `~/.ssh` 或 `~/.aws`。
- 通往规则的每一级文件夹（包括 `.agents`）以及每个规则文件，都必须属于你或 root。
- 这些文件夹和文件都不能是所有用户可写的。`.agents` 或 `rules` 本身是符号链接时只检查其所有者；规则文件夹内部的链接按其目标检查。
- 任何人都能创建 `/tmp/.agents/rules`，它不会被加载。
- Windows 不提供所有者和权限信息，因此在 Windows 上不做这两项检查。
- 位于 `node_modules`、`vendor`、`.git`、`site-packages`、`dist-packages`、`bower_components`、`.venv` 或 `venv` 下的被访问文件，不会加载其所属包的规则文件夹。
- 遍历一个规则文件夹最多 256 个子文件夹，指向大目录树的链接不会拖住智能体。
- 每一步最多加载 512 个规则文件，所有规则文件夹合计。主目录的规则文件夹最先读取，因此其中最多 512 条规则总能加载。其余文件会报告一次，不会加载。
- 规则文本不会关闭其所在的提醒框：规则正文、通配符或路径中的 `system-reminder` 结束标签都会被转义，包括带空格的变体。这只保护提醒框本身，规则文本仍然是给智能体的指令。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| 带 `paths:` 的规则始终不加载 | 只有 `read`、`write`、`edit` 以及 `bash` 命令中写出的文件算作访问；通过通配符或变量找到的文件（`cat $f`、`*.go`）不算。通配符相对于规则文件夹所属目录匹配。`*` 和 `**` 不匹配以 `.` 开头的名称：请写 `.github/**`。 |
| 某条规则完全不加载 | 在 DSH 日志中查找 `scoped-rules: skipped <path>: <reason>`。名称以 `.` 或 `_` 开头的文件，以及匹配 `exclude` 的文件，会被静默跳过。 |
| 克隆仓库的规则没有加载 | 默认 `outsideWorkspace: false` 时，只有工作目录的上层文件夹以及通往被访问文件的文件夹才算数。请在该仓库中开启会话。 |
| `(message budget reached)` | 调大 `maxBytes`，或给规则加上 `paths:`，减少同时加载的规则。 |
| `(over the per-file limit)` | 文件超过了 `maxFileBytes`。拆分文件或调大上限。 |
| 修改了某条规则 | 下一步会重新加载，并标记为 `Updated rule`。 |
| 复用 Claude Code 的规则 | 将 `rulesDir` 设为 `.claude/rules`。 |

无法读取或未通过[信任](#信任)检查的规则文件夹或规则文件，会在 DSH 日志中报告一次，其他规则照常加载。如果无法解析工作目录，这一步不加载新规则，被访问的文件会在下一步重试。如果规则加入后这一步被取消，下一个实际运行的步骤会再次加入。插件不会阻塞智能体。

## 开发

```sh
pnpm install
pnpm test
```

需要 Node 24（24.22.3 起）或 Node 26.13.1 及更高版本，与 DSH 支持的版本一致。测试在临时文件夹上运行规则引擎，并用模拟的 Cordis 上下文运行插件入口。

- CI 在 Linux 上用 Node 24 和 26 运行测试，分别使用锁定的 DSH 依赖包和 npm 上最新发布的依赖包（`next` 和 `latest`）。每周一次的运行会发现插件所导入的 DSH 依赖包中的破坏性变更。
- CI 还在 Windows 上用 Node 24 运行测试。所有者、权限和符号链接相关的测试在 Windows 上跳过。

在 DSH 中试用本地检出：**插件** > **添加插件**，填入检出目录的绝对路径。

<details>
<summary>发布新版本</summary>

1. 为 `CHANGELOG.md` 中的条目加上日期：`## [X.Y.Z] - YYYY-MM-DD`。发布流程会拒绝没有日期的条目。
2. 从 `main` 上的提交推送标签 `vX.Y.Z`。发布流程会检查、打包并发布到 npm，然后发布 GitHub release。
3. 发布流程会等待 npm 将该版本作为 `latest` 提供，且其 tarball 可以下载。
4. 提交到插件列表之前，先在一个干净的 DSH profile 中安装一次。

</details>

## 许可证

[MIT](LICENSE)
