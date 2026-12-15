# Codex Commander — Antigravity × OpenAI Codex Dual-Brain Plugin

[中文文档](./README.md) | **English Documentation**

**Codex Commander** is a native multi-agent orchestration plugin for **Google Antigravity**. It pairs Antigravity's **global codebase planning, browser UI verification, and async workflow management** with your local **OpenAI Codex CLI (`codex`)** as an **isolated execution worker and adversarial red-team reviewer**—complete with a live **Control Tower UI** embedded directly inside Antigravity's right-hand Auxiliary Side Pane.

Zero third-party npm dependencies. Automatically reuses Antigravity's bundled Node runtime if system Node.js is not installed.

---

## Key Features

- **Native Aux Pane Control Tower UI (+ Standalone Browser Mirror)**
  - Chat and plan with Antigravity on the left while monitoring **Main-Brain Task Contracts & QA Rounds** alongside **Codex's real-time `--json` reasoning thoughts, executed commands, syntax-colored `git diff`, and final reports** in the right-hand side pane (`sidecar://codex-commander/tower/`).
- **Smart Git Worktree Isolation & Zero-Orphan Branch Cleanup**
  - Runs small single-file tweaks fast in place, while automatically spinning up isolated external Git worktrees on `codex/<slug>` branches for multi-file features, refactors, or parallel jobs—keeping your working tree 100% clean.
  - **Merge & Burn**: One click on *"Merge & Delete Branch"* or *"Discard & Clean"* atomically removes the external worktree and deletes the temporary `codex/*` branch, backed by an idle `codex/*` branch radar and one-click sweep.
- **Automated Main-Brain QA Retry Loop**
  - When Codex finishes coding, Antigravity automatically runs your test suite and checks diff boundaries inside the isolated worktree. Failures are automatically sent back to the same Codex thread via `codex exec resume` (up to 2 retry rounds) before asking for your merge approval.
- **Adversarial Red-Team Code Review (`challenge`)**
  - Strictly read-only (`-s read-only`) skeptical review mode that challenges architectural assumptions, concurrency/state races, type/numeric edge cases, and test blind spots—presented verbatim without main-agent filtering.
- **`PPID=1` Detached Guardian Daemon (100% Immune to Antigravity Restarts)**
  - Uses a double-forked POSIX session leader (`codex-guardian.py`) with zero pipes bound to Antigravity. Quitting, restarting, or updating Antigravity mid-task never interrupts running Codex jobs; re-attach seamlessly after restart via `wait` or one-click **Resume** in the Control Tower.
- **Visual Default Model / Reasoning Effort Selector & Smart Proxy Tunnel**
  - Dynamically loads available models and supported reasoning effort tiers (`low` → `ultra`) from `~/.codex/models_cache.json`. Uses your saved defaults whenever you don't specify overrides in chat.
  - Built-in system proxy auto-detection and custom local proxy support (automatically stripping conflicting single-cert `SSL_CERT_FILE` overrides) with a one-click connectivity latency test.

---

## Prerequisites

1. **Google Antigravity** (Desktop App v2.22+ or `agy` CLI).
2. **OpenAI Codex CLI** installed and authenticated (`codex --version`).
3. `git` and `python3` available on your system.

---

## Installation

### Option 1: One-Command Install via `agy` CLI (Recommended)

```bash
agy plugin install https://github.com/hjzts/antigravity-codex-commander
```

### Option 2: Clone & Run Local Installer

```bash
git clone https://github.com/hjzts/antigravity-codex-commander.git
cd antigravity-codex-commander
./install.sh
```

> To uninstall: `agy plugin uninstall codex-commander` or `./uninstall.sh`.

---

## Usage Examples (Natural Language in Antigravity)

- **Isolated Feature / Refactor**:
  > *"Have Codex open an isolated worktree to refactor the pricing module with tiered discounts, run the unit tests, and let me know when it's ready to merge."*
- **Adversarial Red-Team Review**:
  > *"Ask Codex to run an adversarial challenge review on my uncommitted changes, focusing on concurrency races and edge-case inputs."*
- **One-Off Model / Effort Override**:
  > *"Have Codex fix this small typo in place using `medium` reasoning effort."*
- **Re-Attach After Restarting Antigravity**:
  > *"Check on and continue waiting for the running Codex job."*

---

## License

Released under the [MIT License](./LICENSE).
