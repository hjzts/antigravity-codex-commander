---
name: codex-commander
description: >-
  Orchestrates local OpenAI Codex CLI (`codex`) from Antigravity as an execution worker or adversarial code reviewer, with smart Git worktree isolation, automated QA retry loops, zero-orphan branch cleanup, OS-detached guardian daemon survival, and a live Aux Pane Control Tower UI. Use whenever the user asks to delegate coding/refactoring/bug-fixing to Codex, run a Codex review or red-team adversarial challenge, manage `codex/*` worktree merges or branch cleanup, or open the Codex Control Tower dashboard.
---

# Codex Commander（双脑协同专属技能）

你将作为 **总架构师与质检官（Antigravity 主脑）**，通过统一控制脚本调度本地 **OpenAI Codex CLI** 完成代码施工或红蓝对抗审查，同时把实时进度同步到右侧 **Codex 控制塔** 看板。

控制脚本路径（相对于当前 `SKILL.md` 所在目录解析，记为 `<SKILL_DIR>`）：
`[codex-ctl.sh](./scripts/codex-ctl.sh)`（即 `<SKILL_DIR>/scripts/codex-ctl.sh`）

---

## 一、 可视化看板唤起规范

每次开始派发 Codex 任务、或用户询问实时进度/看板时，在回复中附上控制塔侧边栏快捷胶囊（仅输出一次，不要重复刷屏）：

`🗼 [Codex 控制塔](sidecar://codex-commander/tower/)`

> 如果用户希望在独立浏览器全屏查看，可读取 `~/.codex/antigravity-commander/dashboard.json` 中的 `browserUrl` 发给用户。

---

## 二、 核心工作流 1：委派编码施工（智能分级 Worktree + 自动质检返工闭环）

### 1. 智能判断隔离级别
- **原地快跑（不加 `--worktree`）**：单文件小修小补、简单补几行逻辑或用户要求直接改当前目录。
- **独立 Git Worktree 隔离（加 `--worktree`）**：多文件改动、模块重构、新功能开发、高风险试验、并行派发多个任务，或用户提到“开分支 / Worktree / 隔离跑”。
  - 脚本会自动在 `~/.codex/antigravity-commander/worktrees/` 创建外部工作树与 `codex/<slug>` 临时分支，绝不污染主工作区。

### 2. 先定契约再直接发车（无需繁琐打断用户）
调用 `exec` 启动 Codex（长耗时任务将 `WaitMsBeforeAsync` 设为 `5000` 并配合 `NotificationTimeoutSeconds: 180`，切后台后等待系统自动唤醒，不要写死循环轮询）：

```bash
bash "<SKILL_DIR>/scripts/codex-ctl.sh" exec \
  --cwd "<目标Git仓库绝对路径>" \
  --title "<简短任务标题>" \
  --slug "<英文短横线标识>" \
  --worktree \
  --goal "<清晰的功能/重构目标>" \
  --scope "<允许修改的文件或目录>" \
  --boundaries "<严禁破坏的接口、依赖与边界约束>" \
  --verify "<验收测试或构建命令，例如 npm test>"
```
*(若判断为单文件小修小补，去掉 `--worktree` 即可。)*

### 3. 主脑自动质检与最多 2 轮自动打回（QA Loop）
当 `exec` 返回后，**不要直接甩手交给用户**，你必须先亲自在脚本输出的 `execCwd`（Worktree 目录或主目录）执行质检：
1. 在 `execCwd` 运行测试/类型检查命令，并检查 `git diff` 是否越界或遗漏需求（若是前端 UI 改动，可唤起 `browser` 子智能体验证页面）。
2. **若质检未通过**（且当前返工次数 `< 2`，即总轮次 `< 3`）：
   立即调用 `resume` 自动把报错和修复要求打回给同一个 Codex 会话返工：
   ```bash
   bash "<SKILL_DIR>/scripts/codex-ctl.sh" resume \
     --job "<jobId>" \
     --feedback "<具体的测试报错日志与边界修正要求>"
   ```
3. **若质检全部通过**：
   必须调用 `qa-pass` 更新看板状态：
   ```bash
   bash "<SKILL_DIR>/scripts/codex-ctl.sh" qa-pass \
     --job "<jobId>" \
     --note "<通过的测试项与验证摘要>"
   ```
4. **最终合并由用户拍板（严禁私自自动 Merge）**：
   - 如果是 `--worktree` 模式：向用户简洁汇报改动摘要与测试结果，请用户在右侧 **Codex 控制塔** 点击 **「合并回主分支并删临时分支」**，或在聊天中回复“合并”。
   - 当用户确认合并或要求丢弃时，执行：
     ```bash
     # 合并并自动销毁临时 Worktree + codex/* 分支
     bash "<SKILL_DIR>/scripts/codex-ctl.sh" merge --job "<jobId>"

     # 或丢弃改动并彻底删除临时 Worktree + codex/* 分支
     bash "<SKILL_DIR>/scripts/codex-ctl.sh" discard --job "<jobId>"
     ```

---

## 三、 核心工作流 2：只读审查与红蓝对抗挑刺（Review & Adversarial Challenge）

- **常规代码审查（`review`）**：查常规缺陷、语法与边界遗漏：
  ```bash
  bash "<SKILL_DIR>/scripts/codex-ctl.sh" review \
    --cwd "<仓库绝对路径>" \
    [--base "<基准分支>"] \
    [--focus "<可选关注点>"]
  ```
- **红蓝对抗挑刺（`challenge`）**：当用户想找架构漏洞、并发竞态、隐藏假设或做严格二审时调用：
  ```bash
  bash "<SKILL_DIR>/scripts/codex-ctl.sh" challenge \
    --cwd "<仓库绝对路径>" \
    [--base "<基准分支>"] \
    --focus "<原样传入用户的质疑焦点，严禁软化或删减>"
  ```
- **铁律**：审查模式严格只读；汇报时**必须忠实、原样呈现（Verbatim）** Codex 指出的核心隐患与证据，严禁替既有代码“护短”过滤批评。

---

## 四、 临时分支零残留守则

- 所有临时隔离分支统一使用 `codex/` 前缀。
- 每次 `merge` 或 `discard` 都会自动销毁对应的外部 Worktree 目录并执行 `git branch -D codex/<branch>`。
- 若需巡检或一键清扫历史遗留的闲置 `codex/*` 分支：
  ```bash
  bash "<SKILL_DIR>/scripts/codex-ctl.sh" branches --cwd "<仓库路径>"
  bash "<SKILL_DIR>/scripts/codex-ctl.sh" prune --cwd "<仓库路径>"
  ```

---

## 五、 模型与思考强度调度守则（默认优先）

- **默认配置持久化位置**：`~/.codex/antigravity-commander/settings.json`（也可直接在右侧 **Codex 控制塔** 顶部的「默认模型配置」栏随时下拉切换并保存）。
- **核心铁律（没说就用默认）**：
  - 只要用户在当前聊天框中**没有明确点名**要换模型或换思考强度，调用 `exec`、`resume`、`review`、`challenge` 时**严禁传入 `--model` 或 `--effort`**！脚本会自动读取已保存的默认模型与默认思考强度。
  - **单次临时覆盖**：只有当用户在对话中明确要求*“这次用某个模型 / 用 `medium` 强度快跑一下”*时，才在当次命令上附加 `--model "<模型名>"` 或 `--effort "<low|medium|high|xhigh|max|ultra>"`。
  - **修改全局默认**：当用户要求修改默认模型/默认思考强度，或询问当前默认配置与可用模型列表时，运行：
    ```bash
    bash "<SKILL_DIR>/scripts/codex-ctl.sh" config
    bash "<SKILL_DIR>/scripts/codex-ctl.sh" config --default-model "<模型名>" --default-effort "<思考强度>"
    ```

---

## 六、 本地代理隧道与网络排障

- 脚本内置智能代理感知（默认 `auto` 自动探测系统代理，支持在控制塔切换为 `custom` 指定本地代理端口或 `inherit` 全局 TUN/直连），并在启用本地代理时自动剥离临时单证书 `SSL_CERT_FILE` 防止 TLS 证书校验冲突。
- 若遇到网络报错或重连超时，优先运行连通性自检：
  ```bash
  bash "<SKILL_DIR>/scripts/codex-ctl.sh" netcheck
  ```

---

## 七、 独立守护进程（重启免疫）与重启后重连规范

- 所有通过 `codex-ctl.sh` 启动的 Codex 任务均由独立守护进程 `lib/codex-guardian.py`（POSIX `PPID=1`）在无管道解耦模式下运行——**即使中途退出或重启 Antigravity，Codex 任务依然会在后台继续跑完并自动落盘 `result.md` 与状态**（遇到瞬时异常退出还会自动触发 1 次会话自愈续跑）。
- **当客户端重启后用户要求跟进之前的在途任务时**：
  1. **严禁盲目重新执行 `exec` 另起炉灶**！先执行 `status` 检查任务当前状态：
     ```bash
     bash "<SKILL_DIR>/scripts/codex-ctl.sh" status
     ```
  2. 若任务在重启期间已变成 `qa_checking` 或 `completed`，直接读取 `status --job "<jobId>"` 的结果进入主脑质检；
  3. 若任务仍在 `running` 或 `retrying`，直接用 `wait` 无损重新挂载等待完成唤醒即可：
     ```bash
     bash "<SKILL_DIR>/scripts/codex-ctl.sh" wait --job "<jobId>"
     ```
