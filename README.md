# Codex Commander — Codex、Antigravity 与 DeepSeek Harness

**中文文档** | [English Documentation](./README_EN.md)

**Codex Commander** 支持两个方向。安装 Codex 技能后，在 Codex 中可以让 Antigravity（`agy`）和 DeepSeek Harness（`dsh`）独立审查、回答问题或修改代码。原有的 Antigravity 插件仍可派发任务给 Codex。两端使用同一份任务记录。

## 从 Codex 调用 agy 和 dsh

需要 Node.js 18+、Python 3.9+（Windows 使用 `python`，macOS 和 Linux 使用 `python3`）。在本机安装并登录想用的 CLI 即可。工作树和差异审查需要 Git。无需安装 npm 依赖，也无需先安装 Antigravity 侧边栏。

在仓库根目录运行以下命令，PowerShell 和 Bash 均可使用。

```sh
node install-codex.mjs
node skills/codex-commander/scripts/codex-ctl.mjs providers
```

在新的 Codex 对话中直接说“请 agy 和 dsh 分别审查未提交的改动，核实后汇总结论”，或“让 DeepSeek 在独立工作树修复退款计算并补测试”。也可以用 `$agy-dsh` 显式选择技能。安装目录为 `$CODEX_HOME/skills/agy-dsh`，默认是 `~/.codex/skills/agy-dsh`。再运行安装命令可更新，`node install-codex.mjs --uninstall` 仅卸载此技能。

### 直接调用控制器

```sh
node skills/codex-commander/scripts/codex-ctl.mjs ask --provider agy --prompt "说明这段逻辑的边界条件"
node skills/codex-commander/scripts/codex-ctl.mjs review --provider both --cwd . --focus "退款是否重复扣除"
node skills/codex-commander/scripts/codex-ctl.mjs exec --provider dsh --cwd . --worktree --goal "修复退款计算" --detach
node skills/codex-commander/scripts/codex-ctl.mjs wait --job <jobId>
node skills/codex-commander/scripts/codex-ctl.mjs resume --job <jobId> --feedback "请再覆盖全额退款"
```

- `providers` 只检查程序路径，支持 `AGY_BIN` 和 `DSH_BIN` 覆盖。`ask` 默认选 `auto`，依次查找 agy、dsh。`exec`、`review`、`challenge` 不指定工具时保留原来的 Codex 默认值。
- `both` 并行问答或审查，分别返回 `results` 和任务 ID。单边失败时保留另一边的结果并返回非零退出码。并行编码时分别运行两次 `exec --worktree`，工作树从已提交的 HEAD 创建。`exec` 省略 `--worktree` 会修改原工作区。
- dsh 分析时使用 `read-only`。没有 `DEEPSEEK_API_KEY` 时会用单次配置启用本机已保存的凭据插件。agy 分析时使用计划模式，拒绝终端命令和文件写入。控制器会把已跟踪文件的 Git 差异快照（至多 64,000 字符）和未跟踪文件名列表提供给 agy，并标明截断。此模式不等于操作系统只读沙箱。
- 两端继承各自的网络与登录环境。仅 agy 支持直接指定 `--model` 和 `--effort`，dsh 沿用 headless 设置。`--prompt-file` 可传入 UTF-8 长文本。提示词和结果保存在 `$CODEX_HOME/antigravity-commander/jobs`。委派前确认可将相关内容交给所选服务。
- `status`、`wait`、`resume` 使用同一 `--job`。恢复时沿用原工具与会话，没有会话 ID 时重新派发原任务。不自动合并。验收后用 `qa-pass` 标记结果，确认后再 `merge` 或 `discard`。

离线测试使用模拟 CLI，不需要模型账号。运行 `node --test tests/cli.test.mjs tests/install.test.mjs` 和 `python tests/test_guardian.py`（macOS/Linux 用 `python3`）。

---

## 从 Antigravity 调用 Codex

- **原生侧边栏双轨控制塔（Aux Pane UI + 独立网页镜像）**
  - 左边在聊天窗与 Antigravity 对话统筹，右边侧边栏（`sidecar://codex-commander/tower/`）实时查看**「主脑任务契约 & 质检轮次」**与**「Codex 实时 `--json` 思考流 / 命令流 / 彩色 `git diff` / 最终报告」**，同时支持在外部浏览器大屏打开。
- **智能分级 Git Worktree 隔离 & 废分支零残留**
  - 小修小补支持原地快跑；多文件重构、新模块开发或并行任务自动在仓库外部创建独立 Git Worktree 与 `codex/<slug>` 临时分支，**主工作区 100% 零污染**。
  - **合并即焚**：点击面板上的「合并回主分支并删临时分支」或「丢弃改动并清分支」，同一秒自动完成 `git worktree remove` + `git branch -D codex/*`，并提供顶部闲置 `codex/*` 分支雷达与一键清扫。
- **主脑自动质检与打回返工闭环（Automated QA Loop）**
  - Codex 施工完成后，Antigravity 主脑先在隔离目录自动跑测试与边界校验；若测试未过，自动通过 `codex exec resume` 原线程打回给 Codex 返工（上限 2 轮防死循环），全绿后再呈交给你拍板合并。
- **红蓝对抗挑刺审查（Adversarial Red-Team Review）**
  - 严格只读沙盒（`-s read-only`），强制 Codex 站在怀疑论挑刺视角挑战架构假设、并发竞态、数值/类型边界与异常回滚隐患，并要求主脑**原样呈现**批评结论，打破单模型“自己审自己”的盲区。
- **`PPID=1` 独立守护进程（重启 Antigravity 100% 免疫）**
  - 底层通过系统 Python 双重 `fork() + setsid()` 启动脱离客户端进程树的无管道守护进程（`codex-guardian.py`）：中途关闭、重启甚至升级 Antigravity，后台跑着的 Codex 大任务依然纹丝不动继续跑完落盘，重启后支持 `wait` 无损重连或面板一键**「🛡️ 断点续跑」**。
- **可视化模型/思考强度配置 & 智能本地代理隧道**
  - 自动读取本地 `~/.codex/models_cache.json` 可用模型库与思考强度档位（`low` → `ultra`），支持面板一键保存默认配置（聊天未额外指定时自动走默认，点名时支持单次覆盖）。
  - 内置本地代理在线探测（支持自动跟随系统代理或指定本地代理端口，并自动剥离临时单证书 `SSL_CERT_FILE` 冲突，WebSocket 直连不降级），面板自带一键测速连通检查。

---

## 协同架构流程图

```mermaid
flowchart LR
    U["开发者 (自然语言指令)"] --> AGY["Antigravity 主脑 (规划 & 质检官)"]
    AGY -->|"生成结构化契约"| CTL["codex-ctl 调度器"]
    CTL -->|"double-fork (PPID=1)"| GD["codex-guardian 独立守护进程"]
    GD -->|"codex exec --json"| CX["OpenAI Codex CLI (Worktree / 只读沙盒)"]
    CX -->|"实时事件流 & Diff"| STATE[("~/.codex/antigravity-commander")]
    STATE <-->|"1.2s 实时同步 & 快捷操作"| UI["右侧边栏 Codex 控制塔 (Aux Pane)"]
    CX -->|"施工完成"| AGY
    AGY -->|"单测失败: resume 原线程返工 (<=2轮)"| CTL
    AGY -->|"质检全绿: 请示拍板"| UI
    UI -->|"一键合并 & 自动销毁 codex/* 分支"| GIT["主分支 Clean Merge"]
```

---

## Antigravity 插件前置条件

1. 已安装 **Google Antigravity**（桌面端 v2.22+ 或 `agy` CLI）。
2. 已安装并登录 **OpenAI Codex CLI**（终端可执行 `codex --version`；支持独立安装的 `codex` 或 macOS `ChatGPT.app` 内置的 `codex-cli`）。
3. 系统自带 `git` 与 `python3`（macOS / Linux 开箱自带）。

---

## Antigravity 插件安装方式

### 方式一：通过 `agy` CLI 从 GitHub 一键安装（推荐）

```bash
agy plugin install https://github.com/hjzts/antigravity-codex-commander
```

### 方式二：克隆仓库后运行本地安装脚本

```bash
git clone https://github.com/hjzts/antigravity-codex-commander.git
cd antigravity-codex-commander
./install.sh
```

> 卸载插件：运行 `agy plugin uninstall codex-commander` 或 `./uninstall.sh`。

---

## 快速上手（自然语言对话示例）

安装启用后无需记复杂命令，直接在 Antigravity 聊天框里用自然语言吩咐即可：

1. **派发大改动（自动开独立 Worktree + 自动跑单测质检）**
   > “让 Codex 开独立 Worktree 把结算模块的阶梯折扣和优惠券封顶逻辑重构一下，跑通全部单元测试后再叫我合并。”
2. **红蓝对抗挑刺（只读找架构和边界漏洞）**
   > “让 Codex 对我当前未提交的代码做一次红蓝对抗挑刺审查，重点挑战并发竞态、类型边界和异常回滚。”
3. **单次临时换模型或思考强度（平时不提则自动用你在面板设的默认值）**
   > “这个小改动让 Codex 用 `medium` 思考强度原地快跑一下。”
4. **重启客户端后无损重连在途大任务**
   > “继续跟进刚才后台跑着的那个 Codex 任务。”
5. **唤起右侧可视化看板与清理分支**
   > 在聊天中点击胶囊链接 `sidecar://codex-commander/tower/`（或直接对 Antigravity 说“打开 Codex 控制塔并清理闲置 `codex/*` 分支”）。

---

## 目录结构

```text
codex-commander/
├── plugin.json                              # Antigravity 插件清单
├── assets/logo.svg                          # 插件图标
├── codex/agy-dsh/                           # 供 Codex 自动发现的技能源文件
├── install-codex.mjs                        # 安装、更新或卸载 Codex 技能
├── tests/                                   # CLI、安装器和守护进程离线测试
├── lib/
│   ├── providers.mjs                        # agy、dsh 路径探测与参数适配
│   ├── core.mjs                             # 状态存储、Git Worktree 合并即焚、模型与代理配置核心库
│   └── codex-guardian.py                    # PPID=1 独立守护进程（重启免疫 + 异常自愈续跑）
├── skills/
│   └── codex-commander/
│       ├── SKILL.md                         # 双脑协同调度规范（契约先行、2轮自动质检、对抗审查）
│       └── scripts/
│           ├── codex-ctl.sh                 # 跨平台 Node 运行时自动寻址入口
│           └── codex-ctl.mjs                # CLI 控制器 (exec/resume/wait/qa-pass/review/challenge/merge/discard/prune/config/netcheck)
├── sidecars/
│   └── tower/
│       ├── sidecar.json                     # Aux Pane UI 侧边栏声明
│       └── main.mjs                         # 控制塔本地服务与双轨可视化前端
├── install.sh                               # 本地一键安装 / 热更新脚本
├── uninstall.sh                             # 本地卸载脚本
└── LICENSE                                  # MIT 开源协议
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
