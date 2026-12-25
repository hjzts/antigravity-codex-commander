---
name: agy-dsh
description: >-
  在 Codex 中把用户指定的任务交给本机 Antigravity CLI（agy）或 DeepSeek Harness（dsh、DeepSeek），支持并行问答、代码审查、独立工作树编码和继续上次委派。Use when asked to delegate to Antigravity or DeepSeek, compare both agents, or follow up on their Commander jobs. 普通编码、单纯讨论模型、安装 CLI 或开发 API 集成不触发委派。
---

# 从 Codex 调用 agy 和 dsh

以本技能安装目录下的 `skills/codex-commander/scripts/codex-ctl.mjs` 为入口。下面用 `<ctl>` 表示它的绝对路径。Windows 直接运行 Node，无需 Bash。保持用户指定的工作目录，用 `--cwd` 显式传入目标项目的绝对路径。不要在技能安装目录里执行项目任务。

## 选择工具

- 用户指定 Antigravity 或 agy 用 `--provider agy`，指定 DeepSeek、DeepSeek Harness 或 dsh 用 `--provider dsh`。用户要双方独立分析时用 `--provider both`。用户允许任选一个时用 `--provider auto`，按 agy、dsh 顺序选首个安装的 CLI。不要擅自换掉指定工具。
- 分派前可运行 `node "<ctl>" providers` 确认路径。它只检查本机安装情况。若当前进程未继承新 PATH，可以使用 `AGY_BIN`、`DSH_BIN` 指定真实程序。遇到 Codex 沙箱阻止访问本机登录、网络或运行目录时，按当前环境的批准流程运行同一命令。不要查找、打印或复制密钥。
- 仅向用户选定的工具提供任务所需内容。不要向外部模型发送凭据或无关材料。任务输入、结果与运行状态保存在 Codex 用户目录下的 `antigravity-commander/jobs`。若已经处于 `COMMANDER_WORKER` 子任务内，直接完成工作，不递归委派。

## 执行

用户指定先后顺序时，按顺序单独调用各工具并等待每项完成。若要求独立判断，不向下一位提供前一位的回答。只有可以并行分析时才用 both。

```text
node "<ctl>" ask --provider agy --cwd "<项目>" --prompt "解释这个算法在空输入时的行为"
node "<ctl>" review --provider both --cwd "<项目>" --focus "检查未提交改动中的退款计算和边界条件"
node "<ctl>" exec --provider dsh --cwd "<项目>" --worktree --goal "修正退款公式并补充单测" --scope "src 和 tests" --verify "npm test"
```

按意图使用 `ask` 提问、`review` 审查、`challenge` 质疑设计或 `exec` 修改。审查默认针对未提交改动，`--base <分支>` 指定对照。分析时 dsh 使用 read-only，agy 使用计划模式并拒绝文件写入，该模式不提供完整的操作系统只读隔离。复杂文本可通过 UTF-8 `--prompt-file` 替代 `--prompt`。

仅在有修改授权时使用 `exec`。多文件或并行工作优先 `--worktree`，它从已提交的 HEAD 创建隔离分支，不含未提交内容。两边同时编码要分别派发，给每个任务独立工作树。需要修改原目录已有的未提交内容时省略 `--worktree`，不要让两个工具同时写同一目录。

## 跟进与验收

- 长任务加 `--detach`，保留每个 `jobId`。用 `node "<ctl>" status --job <id>` 查看进度，用 `node "<ctl>" wait --job <id>` 等待最终输出。双路返回 `results` 数组，即使一方失败也要分别核查。
- 把回复视作待核查的建议。报告来源、实测结果、分歧和失败原因，不能仅凭零退出码声称改动正确。
- 编码任务出现 `qa_checking` 后，在返回的 `execCwd` 检查 diff 并运行适用测试。失败时用 `node "<ctl>" resume --job <id> --feedback "失败证据及修复要求"` 回到原工具，连续两轮返工未解决则停止重试并汇报。没有会话 ID 时会重新派发原任务并附上反馈。
- 验收通过后运行 `node "<ctl>" qa-pass --job <id> --note "实测结果"`。保留隔离工作树，只有用户授权合并或丢弃时才用 `merge --job <id>` 或 `discard --job <id>`。
