import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ensureDirs,
  DASHBOARD_INFO_FILE,
  listJobs,
  readJobMeta,
  readJobEvents,
  readJobResult,
  computeJobDiff,
  mergeWorktreeJob,
  discardJob,
  abortJob,
  resumeJobInBackground,
  scanCodexBranches,
  pruneIdleCodexBranches,
  getCommanderSettings,
  saveCommanderSettings,
  listAvailableCodexModels,
  buildCodexChildEnv,
  testCodexConnectivity
} from '../../lib/core.mjs';

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '/* standalone mode */';
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function safeTokenMatch(provided, expected) {
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function renderControlTowerHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Codex Commander 控制塔</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: light dark;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 12px;
      background: var(--background, #0f1117);
      color: var(--foreground, #e6edf3);
      font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    }
    @media (prefers-color-scheme: light) {
      body {
        background: var(--background, #f8fafc);
        color: var(--foreground, #0f172a);
      }
    }
    .mono {
      font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
    }
    .shell {
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-width: 1440px;
      margin: 0 auto;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.06));
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 13.5px;
    }
    .pulse {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #10b981;
      flex-shrink: 0;
    }
    .pulse[data-busy="true"] {
      background: #3b82f6;
      box-shadow: 0 0 0 4px rgba(59, 130, 246, 0.22);
      animation: breathe 1.4s infinite ease-in-out;
    }
    @keyframes breathe {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.22); opacity: 0.72; }
    }
    .top-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: rgba(128, 128, 128, 0.08);
      color: var(--muted-foreground, #8b949e);
    }
    .pill.ok { color: #10b981; border-color: rgba(16, 185, 129, 0.35); background: rgba(16, 185, 129, 0.1); }
    .pill.warn { color: #f59e0b; border-color: rgba(245, 158, 11, 0.4); background: rgba(245, 158, 11, 0.12); }
    .pill.info { color: #3b82f6; border-color: rgba(59, 130, 246, 0.4); background: rgba(59, 130, 246, 0.12); }
    .pill.err { color: #ef4444; border-color: rgba(239, 68, 68, 0.4); background: rgba(239, 68, 68, 0.12); }
    .pill.model-tag {
      color: #c084fc;
      border-color: rgba(192, 132, 252, 0.38);
      background: rgba(168, 85, 247, 0.13);
      font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
    }
    @media (prefers-color-scheme: light) {
      .pill.model-tag {
        color: #7e22ce;
        border-color: rgba(126, 34, 206, 0.3);
        background: rgba(168, 85, 247, 0.1);
      }
    }

    .config-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 10px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.04));
      font-size: 12px;
    }
    .config-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    select, input.cfg-input {
      appearance: auto;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      background: var(--background, rgba(0, 0, 0, 0.2));
      color: var(--foreground, inherit);
      border-radius: 6px;
      padding: 4px 8px;
      font: inherit;
      font-size: 11.5px;
    }
    input.cfg-input {
      width: 145px;
    }

    button {
      appearance: none;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.26));
      background: var(--card, rgba(128, 128, 128, 0.1));
      color: var(--foreground, inherit);
      border-radius: 7px;
      padding: 5px 10px;
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: opacity 0.12s ease, transform 0.08s ease;
    }
    button:hover:not(:disabled) { opacity: 0.88; }
    button:active:not(:disabled) { transform: translateY(1px); }
    button:disabled { opacity: 0.48; cursor: default; }
    button.primary {
      background: #10b981;
      border-color: #059669;
      color: #ffffff;
      font-weight: 600;
    }
    button.warn-btn {
      background: rgba(245, 158, 11, 0.16);
      border-color: rgba(245, 158, 11, 0.45);
      color: #f59e0b;
    }
    button.danger {
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(239, 68, 68, 0.42);
      color: #ef4444;
    }

    .toast {
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 12px;
      border: 1px solid rgba(59, 130, 246, 0.35);
      background: rgba(59, 130, 246, 0.1);
    }

    .jobs-strip {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 3px;
    }
    .job-chip {
      flex: 0 0 auto;
      max-width: 240px;
      text-align: left;
      padding: 7px 10px;
      border-radius: 9px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.05));
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .job-chip[data-active="true"] {
      border-color: var(--primary, #3b82f6);
      box-shadow: 0 0 0 1px var(--primary, #3b82f6);
      background: rgba(59, 130, 246, 0.08);
    }
    .job-chip-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
    }
    .job-chip-title {
      font-weight: 600;
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .dual-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 10px;
    }
    @media (min-width: 820px) {
      .dual-grid {
        grid-template-columns: 350px 1fr;
        align-items: start;
      }
    }

    .panel {
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.05));
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-width: 0;
    }
    .panel-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.16));
    }
    .panel-title {
      font-size: 12.5px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-wrap: anywhere;
    }
    .role-tag {
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 4px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .role-host { background: rgba(139, 92, 246, 0.16); color: #a78bfa; }
    .role-worker { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    @media (prefers-color-scheme: light) {
      .role-host { color: #6d28d9; }
      .role-worker { color: #047857; }
    }

    .kv-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .kv-item {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .kv-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--muted-foreground, #8b949e);
    }
    .kv-val {
      font-size: 12px;
      word-break: break-word;
      white-space: pre-wrap;
    }
    .code-inline {
      padding: 3px 6px;
      border-radius: 5px;
      background: rgba(128, 128, 128, 0.13);
      font-size: 11.5px;
    }

    .git-box {
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px dashed var(--border, rgba(128, 128, 128, 0.3));
      background: rgba(128, 128, 128, 0.05);
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11.5px;
    }

    .control-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      padding-top: 4px;
    }

    .qa-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .qa-item {
      padding: 6px 8px;
      border-radius: 7px;
      font-size: 11.5px;
      border-left: 3px solid #10b981;
      background: rgba(16, 185, 129, 0.08);
    }
    .qa-item[data-pass="false"] {
      border-left-color: #f59e0b;
      background: rgba(245, 158, 11, 0.09);
    }

    .tabs {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
    }
    .tab-btn {
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 11.5px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted-foreground, #8b949e);
    }
    .tab-btn[data-selected="true"] {
      background: rgba(59, 130, 246, 0.14);
      color: #60a5fa;
      border-color: rgba(59, 130, 246, 0.35);
      font-weight: 600;
    }

    .stream-box {
      max-height: 520px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 7px;
      padding-right: 3px;
    }
    .ev-card {
      padding: 7px 9px;
      border-radius: 7px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.16));
      background: rgba(128, 128, 128, 0.04);
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .ev-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 600;
    }
    .ev-kind-thought { color: #a78bfa; }
    .ev-kind-command, .ev-kind-command_done { color: #38bdf8; }
    .ev-kind-file { color: #34d399; }
    .ev-kind-qa { color: #fbbf24; }
    .ev-kind-error { color: #f87171; }
    .ev-kind-system { color: #60a5fa; }
    .ev-time {
      font-weight: 400;
      color: var(--muted-foreground, #8b949e);
      font-size: 10.5px;
    }
    .ev-body {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 11.5px;
      line-height: 1.48;
    }

    .diff-box, .report-box {
      max-height: 520px;
      overflow: auto;
      padding: 9px;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.22);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.18));
      font-size: 11.5px;
      line-height: 1.48;
      white-space: pre-wrap;
      word-break: break-word;
    }
    @media (prefers-color-scheme: light) {
      .diff-box, .report-box { background: rgba(15, 23, 42, 0.04); }
    }
    .diff-line { display: block; padding: 0 4px; border-radius: 2px; }
    .diff-add { background: rgba(16, 185, 129, 0.16); color: #10b981; }
    .diff-del { background: rgba(239, 68, 68, 0.16); color: #ef4444; }
    .diff-hunk { color: #3b82f6; font-weight: 600; }
    .diff-file { font-weight: 700; color: var(--foreground); margin-top: 6px; border-top: 1px solid rgba(128,128,128,0.2); padding-top: 4px; }

    .empty-state {
      padding: 28px 16px;
      text-align: center;
      color: var(--muted-foreground, #8b949e);
      border: 1px dashed var(--border, rgba(128, 128, 128, 0.25));
      border-radius: 10px;
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <span class="pulse" id="global-pulse"></span>
        <span>Codex Commander 控制塔</span>
        <span class="pill" id="summary-pill">就绪</span>
      </div>
      <div class="top-actions">
        <span class="pill ok" id="branch-pill">codex/* 废分支: 0 残留</span>
        <button type="button" class="warn-btn" id="prune-btn" hidden>一键清理闲置分支</button>
        <button type="button" id="copy-url-btn" title="复制独立网页地址在外部浏览器大屏打开">浏览器打开</button>
      </div>
    </header>

    <section class="config-bar">
      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
        <span style="font-weight:600;">Codex 默认模型</span>
        <span class="pill model-tag" id="default-model-badge">加载中…</span>
        <span style="font-size:11px;color:var(--muted-foreground,#8b949e);">仅用于派给 Codex 的任务。agy 和 dsh 沿用各自的设置。</span>
      </div>
      <div class="config-controls">
        <label style="font-size:11px;color:var(--muted-foreground,#8b949e);">模型</label>
        <select id="cfg-model-select" class="mono"></select>
        <input type="text" id="cfg-model-custom" class="cfg-input mono" placeholder="输入自定义模型名" hidden />
        <label style="font-size:11px;color:var(--muted-foreground,#8b949e);">思考强度</label>
        <select id="cfg-effort-select" class="mono"></select>
        <button type="button" class="primary" id="save-cfg-btn">保存默认</button>
      </div>
    </section>

    <section class="config-bar">
      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
        <span style="font-weight:600;">网络代理隧道</span>
        <span class="pill ok" id="proxy-status-badge">检测中…</span>
      </div>
      <div class="config-controls">
        <select id="cfg-proxy-mode">
          <option value="custom">指定本地代理</option>
          <option value="auto">跟随 macOS 系统代理</option>
          <option value="inherit">不覆盖 (依赖全局 TUN)</option>
        </select>
        <input type="text" id="cfg-http-proxy" class="cfg-input mono" style="width:175px;" placeholder="http://127.0.0.1:7897" />
        <input type="text" id="cfg-all-proxy" class="cfg-input mono" style="width:185px;" placeholder="socks5://127.0.0.1:7897" />
        <button type="button" id="test-proxy-btn">测试 Codex 连接</button>
        <button type="button" class="primary" id="save-proxy-btn">保存代理</button>
      </div>
    </section>

    <div class="toast" id="toast" hidden></div>

    <div class="jobs-strip" id="jobs-strip" hidden></div>

    <div class="empty-state" id="empty-state">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:4px;color:var(--foreground)">等待协作任务</div>
      <div>在 Codex 中说“让 agy 审查当前改动”或“请 dsh 解释这个模块”，也可以在 Antigravity 中说“让 Codex 实现这个功能”。这里会显示任务进度、代码差异和最终报告。</div>
    </div>

    <main class="dual-grid" id="main-grid" hidden>
      <!-- Track A: dispatcher -->
      <section class="panel">
        <div class="panel-header">
          <div class="panel-title">
            <span class="role-tag role-host" id="host-tag"></span>
            <span>任务与工作区</span>
          </div>
          <span class="pill" id="job-status-pill"></span>
        </div>

        <div class="git-box" id="git-box"></div>

        <div class="control-bar" id="control-bar" hidden>
          <button type="button" class="primary" id="merge-btn" hidden>合并回主分支并删临时分支</button>
          <button type="button" class="primary" id="resume-btn" hidden>🛡️ 断点续跑 (Resume)</button>
          <button type="button" class="danger" id="discard-btn" hidden>丢弃改动并清分支</button>
          <button type="button" class="danger" id="abort-btn" hidden>中止任务</button>
        </div>

        <div class="kv-list">
          <div class="kv-item">
            <span class="kv-label">任务目标 (Goal)</span>
            <div class="kv-val" id="c-goal"></div>
          </div>
          <div class="kv-item">
            <span class="kv-label">任务范围 (Scope)</span>
            <div class="kv-val" id="c-scope"></div>
          </div>
          <div class="kv-item">
            <span class="kv-label">红线边界 (Boundaries)</span>
            <div class="kv-val" id="c-boundaries"></div>
          </div>
          <div class="kv-item" id="c-verify-wrap">
            <span class="kv-label">自检与质检命令 (Verify)</span>
            <div class="kv-val mono code-inline" id="c-verify"></div>
          </div>
        </div>

        <div id="qa-wrap" hidden>
          <div class="kv-label" style="margin-bottom:5px">质检与重试记录</div>
          <div class="qa-list" id="qa-list"></div>
        </div>
      </section>

      <!-- Track B: worker -->
      <section class="panel">
        <div class="panel-header">
          <div class="panel-title" style="flex-wrap:wrap;">
            <span class="role-tag role-worker" id="worker-tag"></span>
            <span id="codex-panel-title">实时执行监控</span>
            <span class="pill model-tag" id="job-model-pill" hidden></span>
          </div>
          <div class="tabs">
            <button type="button" class="tab-btn" data-tab="stream" data-selected="true">实时动态流</button>
            <button type="button" class="tab-btn" data-tab="diff">代码 Diff</button>
            <button type="button" class="tab-btn" data-tab="report">最终报告</button>
          </div>
        </div>

        <div id="tab-stream" class="stream-box"></div>
        <div id="tab-diff" class="diff-box mono" hidden></div>
        <div id="tab-report" class="report-box" hidden></div>
      </section>
    </main>
  </div>

  <script>
    (() => {
      const params = new URLSearchParams(location.search);
      const token = params.get('token') || '';
      let selectedJobId = null;
      let latestSeenJobId = null;
      let activeTab = 'stream';
      let browserUrl = '';
      let actionBusy = false;
      let catalogModels = [];
      let configDirty = false;
      let lastSyncedDefaultsKey = '';
      let proxyDirty = false;
      let lastSyncedProxyKey = '';

      const el = id => document.getElementById(id);
      const globalPulse = el('global-pulse');
      const summaryPill = el('summary-pill');
      const branchPill = el('branch-pill');
      const pruneBtn = el('prune-btn');
      const copyUrlBtn = el('copy-url-btn');
      const toast = el('toast');
      const jobsStrip = el('jobs-strip');
      const emptyState = el('empty-state');
      const mainGrid = el('main-grid');

      function authUrl(path) {
        const sep = path.includes('?') ? '&' : '?';
        return token ? (path + sep + 'token=' + encodeURIComponent(token)) : path;
      }
      function authHeaders(json = false) {
        const h = {};
        if (json) h['Content-Type'] = 'application/json';
        if (token) h['x-sidecar-token'] = token;
        return h;
      }

      function showToast(msg, isErr = false) {
        toast.hidden = false;
        toast.textContent = msg;
        toast.style.borderColor = isErr ? 'rgba(239,68,68,0.45)' : 'rgba(16,185,129,0.45)';
        toast.style.background = isErr ? 'rgba(239,68,68,0.12)' : 'rgba(16,185,129,0.12)';
        clearTimeout(showToast._t);
        showToast._t = setTimeout(() => { toast.hidden = true; }, 4200);
      }

      const STATUS_MAP = {
        running: { text: '运行中', cls: 'info' },
        retrying: { text: '重试中', cls: 'warn' },
        qa_checking: { text: '待质检', cls: 'warn' },
        awaiting_merge: { text: '质检通过 · 待合并', cls: 'ok' },
        completed: { text: '已完成', cls: 'ok' },
        merged: { text: '已合并 · 分支已删', cls: 'ok' },
        discarded: { text: '已丢弃 · 分支已删', cls: 'pill' },
        aborted: { text: '已中止', cls: 'err' },
        failed: { text: '执行失败', cls: 'err' }
      };

      const MODE_MAP = {
        exec: '编码',
        ask: '问答',
        challenge: '对抗审查',
        review: '代码审查'
      };

      const PROVIDERS = {
        codex: { host: 'Antigravity', worker: 'Codex', cli: 'Codex' },
        agy: { host: 'Codex', worker: 'Antigravity', cli: 'agy' },
        dsh: { host: 'Codex', worker: 'DeepSeek Harness', cli: 'dsh' }
      };

      function providerFor(job) {
        return PROVIDERS[job.provider] || PROVIDERS.codex;
      }

      function modelLabel(job) {
        const model = job.model || providerFor(job).cli + ' 默认模型';
        return job.reasoningEffort ? model + ' · ' + job.reasoningEffort : model;
      }

      function fmtElapsed(startIso, endIso) {
        if (!startIso) return '';
        const s = Math.max(0, Math.round(((endIso ? Date.parse(endIso) : Date.now()) - Date.parse(startIso)) / 1000));
        if (s < 60) return s + 's';
        return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
      }

      function fmtTime(iso) {
        if (!iso) return '';
        try { return new Date(iso).toTimeString().slice(0, 8); } catch { return ''; }
      }

      document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          activeTab = btn.dataset.tab;
          document.querySelectorAll('.tab-btn').forEach(b => {
            b.dataset.selected = String(b.dataset.tab === activeTab);
          });
          el('tab-stream').hidden = activeTab !== 'stream';
          el('tab-diff').hidden = activeTab !== 'diff';
          el('tab-report').hidden = activeTab !== 'report';
        });
      });

      copyUrlBtn.addEventListener('click', async () => {
        const target = browserUrl || location.href;
        try {
          await navigator.clipboard.writeText(target);
          showToast('已复制独立监控网页链接，可直接粘贴到 Chrome / Safari 全屏打开：' + target);
        } catch {
          showToast('独立访问地址：' + target);
        }
      });

      pruneBtn.addEventListener('click', async () => {
        if (actionBusy) return;
        actionBusy = true;
        pruneBtn.disabled = true;
        try {
          const res = await fetch(authUrl('/api/prune'), { method: 'POST', headers: authHeaders(true), body: '{}' });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '清理失败');
          showToast('已彻底清理 ' + (data.removed?.length || 0) + ' 个闲置 codex/* 临时分支！');
          await poll();
        } catch (err) {
          showToast(err.message, true);
        } finally {
          actionBusy = false;
          pruneBtn.disabled = false;
        }
      });

      async function postJobAction(endpoint, confirmText) {
        if (!selectedJobId || actionBusy) return;
        actionBusy = true;
        try {
          const res = await fetch(authUrl(endpoint), {
            method: 'POST',
            headers: authHeaders(true),
            body: JSON.stringify({ jobId: selectedJobId })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '操作失败');
          showToast(confirmText);
          await poll();
        } catch (err) {
          showToast(err.message, true);
        } finally {
          actionBusy = false;
        }
      }

      el('merge-btn').addEventListener('click', () => postJobAction('/api/merge', '已合并回主分支，并自动删除了临时 Worktree 与 codex/* 分支！'));
      el('resume-btn').addEventListener('click', () => postJobAction('/api/resume', '已重新启动任务。'));
      el('discard-btn').addEventListener('click', () => postJobAction('/api/discard', '已丢弃该改动并彻底删除临时 Worktree 与 codex/* 分支！'));
      el('abort-btn').addEventListener('click', () => postJobAction('/api/abort', '已中止任务。'));

      const modelSelect = el('cfg-model-select');
      const modelCustom = el('cfg-model-custom');
      const effortSelect = el('cfg-effort-select');
      const saveCfgBtn = el('save-cfg-btn');
      const defaultModelBadge = el('default-model-badge');
      const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

      function populateEffortOptions(modelSlug, preferredEffort) {
        const found = catalogModels.find(m => m.slug === modelSlug);
        const efforts = (found && Array.isArray(found.efforts) && found.efforts.length)
          ? found.efforts
          : FALLBACK_EFFORTS;
        effortSelect.textContent = '';
        for (const ef of efforts) {
          const opt = document.createElement('option');
          opt.value = ef;
          opt.textContent = ef;
          effortSelect.appendChild(opt);
        }
        if (preferredEffort && efforts.includes(preferredEffort)) {
          effortSelect.value = preferredEffort;
        } else {
          effortSelect.value = efforts[efforts.length - 1];
        }
      }

      function syncSettingsControls(settings, availableModels) {
        if (!settings) return;
        defaultModelBadge.textContent = modelLabel({ model: settings.defaultModel, reasoningEffort: settings.defaultEffort });
        if (Array.isArray(availableModels) && availableModels.length) {
          catalogModels = availableModels;
        }
        const key = JSON.stringify({
          m: settings.defaultModel,
          e: settings.defaultEffort,
          list: catalogModels.map(x => x.slug)
        });
        if (configDirty || key === lastSyncedDefaultsKey) return;
        lastSyncedDefaultsKey = key;

        modelSelect.textContent = '';
        const slugs = new Set(catalogModels.map(m => m.slug));
        for (const m of catalogModels) {
          const opt = document.createElement('option');
          opt.value = m.slug;
          opt.textContent = m.slug;
          modelSelect.appendChild(opt);
        }
        const customOpt = document.createElement('option');
        customOpt.value = '__custom__';
        customOpt.textContent = '自定义模型名…';
        modelSelect.appendChild(customOpt);

        if (slugs.has(settings.defaultModel)) {
          modelSelect.value = settings.defaultModel;
          modelCustom.hidden = true;
        } else {
          modelSelect.value = '__custom__';
          modelCustom.hidden = false;
          modelCustom.value = settings.defaultModel || '';
        }
        populateEffortOptions(settings.defaultModel, settings.defaultEffort);
      }

      modelSelect.addEventListener('change', () => {
        configDirty = true;
        if (modelSelect.value === '__custom__') {
          modelCustom.hidden = false;
          modelCustom.focus();
          populateEffortOptions('', effortSelect.value);
        } else {
          modelCustom.hidden = true;
          populateEffortOptions(modelSelect.value, effortSelect.value);
        }
      });
      modelCustom.addEventListener('input', () => { configDirty = true; });
      effortSelect.addEventListener('change', () => { configDirty = true; });

      saveCfgBtn.addEventListener('click', async () => {
        const chosenModel = modelSelect.value === '__custom__'
          ? modelCustom.value.trim()
          : modelSelect.value;
        if (!chosenModel) {
          showToast('请输入有效的模型名称', true);
          return;
        }
        const chosenEffort = effortSelect.value;
        saveCfgBtn.disabled = true;
        try {
          const res = await fetch(authUrl('/api/settings'), {
            method: 'POST',
            headers: authHeaders(true),
            body: JSON.stringify({ defaultModel: chosenModel, defaultEffort: chosenEffort })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '保存失败');
          configDirty = false;
          lastSyncedDefaultsKey = '';
          syncSettingsControls(data.settings, catalogModels);
          showToast('已更新 Codex 默认模型为 ' + data.settings.defaultModel + ' · ' + data.settings.defaultEffort);
        } catch (err) {
          showToast(err.message, true);
        } finally {
          saveCfgBtn.disabled = false;
        }
      });

      const proxyStatusBadge = el('proxy-status-badge');
      const proxyModeSelect = el('cfg-proxy-mode');
      const httpProxyInput = el('cfg-http-proxy');
      const allProxyInput = el('cfg-all-proxy');
      const testProxyBtn = el('test-proxy-btn');
      const saveProxyBtn = el('save-proxy-btn');

      function updateProxyInputVisibility() {
        const isCustom = proxyModeSelect.value === 'custom';
        httpProxyInput.hidden = !isCustom;
        allProxyInput.hidden = !isCustom;
      }

      function syncProxyControls(settings, proxyInfo) {
        if (proxyInfo) {
          if (proxyInfo.mode === 'inherit') {
            proxyStatusBadge.className = 'pill info';
            proxyStatusBadge.textContent = '直连 / 依赖全局 TUN';
          } else if (proxyInfo.reachable && proxyInfo.active) {
            proxyStatusBadge.className = 'pill ok';
            proxyStatusBadge.textContent = '代理在线: ' + (proxyInfo.httpProxy || proxyInfo.allProxy);
          } else {
            proxyStatusBadge.className = 'pill err';
            proxyStatusBadge.textContent = '端口未监听: ' + (proxyInfo.httpProxy || settings?.httpProxy || '未检测到梯子');
          }
        }
        if (!settings) return;
        const pKey = JSON.stringify({
          pm: settings.proxyMode,
          hp: settings.httpProxy,
          ap: settings.allProxy
        });
        if (proxyDirty || pKey === lastSyncedProxyKey) return;
        lastSyncedProxyKey = pKey;
        proxyModeSelect.value = settings.proxyMode || 'custom';
        httpProxyInput.value = settings.httpProxy || 'http://127.0.0.1:7897';
        allProxyInput.value = settings.allProxy || 'socks5://127.0.0.1:7897';
        updateProxyInputVisibility();
      }

      proxyModeSelect.addEventListener('change', () => {
        proxyDirty = true;
        updateProxyInputVisibility();
      });
      httpProxyInput.addEventListener('input', () => { proxyDirty = true; });
      allProxyInput.addEventListener('input', () => { proxyDirty = true; });

      saveProxyBtn.addEventListener('click', async () => {
        saveProxyBtn.disabled = true;
        try {
          const res = await fetch(authUrl('/api/settings'), {
            method: 'POST',
            headers: authHeaders(true),
            body: JSON.stringify({
              proxyMode: proxyModeSelect.value,
              httpProxy: httpProxyInput.value.trim(),
              allProxy: allProxyInput.value.trim()
            })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '保存代理失败');
          proxyDirty = false;
          lastSyncedProxyKey = '';
          await poll();
          showToast('已保存代理配置！');
        } catch (err) {
          showToast(err.message, true);
        } finally {
          saveProxyBtn.disabled = false;
        }
      });

      testProxyBtn.addEventListener('click', async () => {
        testProxyBtn.disabled = true;
        testProxyBtn.textContent = '测速中…';
        try {
          const res = await fetch(authUrl('/api/proxy-test'), {
            method: 'POST',
            headers: authHeaders(true),
            body: '{}'
          });
          const data = await res.json();
          if (data.ok) {
            showToast('连通 chatgpt.com 成功！状态码 HTTP ' + data.httpStatus + ' · 耗时 ' + data.latencyMs + 'ms');
          } else {
            showToast('连通失败：' + (data.proxyInfo?.warning || data.error || '超时'), true);
          }
        } catch (err) {
          showToast('测速请求失败：' + err.message, true);
        } finally {
          testProxyBtn.disabled = false;
          testProxyBtn.textContent = '测试 Codex 连接';
        }
      });

      function renderDiff(diffText) {
        const box = el('tab-diff');
        box.textContent = '';
        if (!diffText || !diffText.trim()) {
          box.textContent = '暂无代码变更。';
          return;
        }
        const frag = document.createDocumentFragment();
        for (const line of diffText.split('\\n')) {
          const span = document.createElement('span');
          span.className = 'diff-line';
          if (line.startsWith('diff --git ')) span.classList.add('diff-file');
          else if (line.startsWith('@@')) span.classList.add('diff-hunk');
          else if (line.startsWith('+') && !line.startsWith('+++')) span.classList.add('diff-add');
          else if (line.startsWith('-') && !line.startsWith('---')) span.classList.add('diff-del');
          span.textContent = line;
          frag.appendChild(span);
        }
        box.appendChild(frag);
      }

      function renderDetail(detail) {
        const meta = detail.meta;
        if (!meta) return;

        const provider = providerFor(meta);
        el('host-tag').textContent = provider.host + ' 派发';
        el('worker-tag').textContent = provider.worker + ' 执行';
        const isRunning = meta.status === 'running' || meta.status === 'retrying';
        const st = STATUS_MAP[meta.status] || { text: meta.status, cls: '' };
        const statusPill = el('job-status-pill');
        statusPill.className = 'pill ' + st.cls;
        statusPill.textContent = st.text + (meta.round > 1 ? ' (R' + meta.round + ')' : '');

        // Git Isolation Box
        const gitBox = el('git-box');
        gitBox.textContent = '';
        if (meta.isolation === 'worktree') {
          const line1 = document.createElement('div');
          line1.innerHTML = '<strong>隔离模式：</strong>独立 Git Worktree';
          const line2 = document.createElement('div');
          line2.className = 'mono';
          line2.textContent = (meta.baseBranch || 'HEAD') + '  ←  ' + (meta.branchName || '');
          const line3 = document.createElement('div');
          line3.style.color = meta.branchCleaned ? '#10b981' : '#3b82f6';
          line3.textContent = meta.branchCleaned
            ? '✓ 临时分支与外部 Worktree 目录均已自动销毁（零残留）'
            : '● 隔离工作树活跃中（主工作区零污染）';
          gitBox.append(line1, line2, line3);
        } else if (meta.provider === 'agy' && meta.mode !== 'exec') {
          gitBox.textContent = 'Antigravity 计划模式（plan），未强制只读。';
        } else if (meta.isolation === 'read-only') {
          gitBox.textContent = provider.worker + ' 只读模式（read-only）';
        } else {
          gitBox.textContent = '当前分支原地快速执行（' + (meta.baseBranch || 'workspace') + '）';
        }
        if (meta.daemonized) {
          const dLine = document.createElement('div');
          dLine.style.marginTop = '3px';
          dLine.style.fontSize = '11px';
          dLine.style.color = isRunning ? '#10b981' : 'var(--muted-foreground, #8b949e)';
          dLine.textContent = isRunning
            ? ('守护进程托管中' + (meta.guardianPid ? ' · PID ' + meta.guardianPid : ''))
            : '已由独立守护进程执行';
          gitBox.appendChild(dLine);
        }

        // Control Buttons
        const canMerge = !isRunning && meta.isolation === 'worktree' && ['awaiting_merge', 'completed'].includes(meta.status);
        const canResume = ['failed', 'aborted'].includes(meta.status) &&
          (meta.sessionId || meta.mode === 'exec' || provider !== PROVIDERS.codex);
        const canDiscard = !isRunning && meta.isolation === 'worktree' && !meta.branchCleaned && !['merged', 'discarded'].includes(meta.status);

        el('abort-btn').hidden = !isRunning;
        el('abort-btn').textContent = '中止 ' + provider.cli + ' 任务';
        el('merge-btn').hidden = !canMerge;
        el('resume-btn').hidden = !canResume;
        el('resume-btn').textContent = meta.sessionId ? '继续原会话' : '重新派发任务';
        el('discard-btn').hidden = !canDiscard;
        el('control-bar').hidden = !(isRunning || canMerge || canResume || canDiscard);

        // Contract
        el('c-goal').textContent = meta.contract?.goal || '—';
        el('c-scope').textContent = meta.contract?.scope || '—';
        el('c-boundaries').textContent = meta.contract?.boundaries || '—';
        const verifyCmd = meta.contract?.verifyCmd || '';
        el('c-verify-wrap').hidden = !verifyCmd;
        el('c-verify').textContent = verifyCmd;

        // QA History
        const qaHist = Array.isArray(meta.qaHistory) ? meta.qaHistory : [];
        el('qa-wrap').hidden = qaHist.length === 0;
        const qaList = el('qa-list');
        qaList.textContent = '';
        for (const q of qaHist) {
          const item = document.createElement('div');
          item.className = 'qa-item';
          item.dataset.pass = String(Boolean(q.passed));
          item.textContent = '第 ' + q.round + ' 轮质检 ' + (q.passed ? '✓ 通过：' : '↺ 打回返工：') + q.summary;
          qaList.appendChild(item);
        }

        // Stream Events & Model Badge
        el('codex-panel-title').textContent = (MODE_MAP[meta.mode] || meta.mode) + ' · ' + (meta.title || meta.id);
        const jobModelPill = el('job-model-pill');
        jobModelPill.hidden = false;
        jobModelPill.textContent = modelLabel(meta) + (meta.isCustomOverride ? ' (单次指定)' : '');
        const streamBox = el('tab-stream');
        const wasNearBottom = streamBox.scrollHeight - streamBox.scrollTop - streamBox.clientHeight < 60;
        streamBox.textContent = '';
        const events = detail.events || [];
        if (!events.length) {
          streamBox.textContent = isRunning ? '正在等待 ' + provider.worker + ' 输出…' : '暂无事件记录。';
        } else {
          const frag = document.createDocumentFragment();
          for (const ev of events) {
            const card = document.createElement('div');
            card.className = 'ev-card';
            const head = document.createElement('div');
            head.className = 'ev-head';
            const lbl = document.createElement('span');
            lbl.className = 'ev-kind-' + (ev.kind || 'log');
            lbl.textContent = ev.label || ev.kind || '事件';
            const tm = document.createElement('span');
            tm.className = 'ev-time mono';
            tm.textContent = fmtTime(ev.at);
            head.append(lbl, tm);

            const body = document.createElement('pre');
            body.className = 'ev-body' + (['command', 'command_done', 'file'].includes(ev.kind) ? ' mono' : '');
            body.textContent = ev.text || '';
            card.append(head, body);
            frag.appendChild(card);
          }
          streamBox.appendChild(frag);
          if (wasNearBottom || isRunning) {
            streamBox.scrollTop = streamBox.scrollHeight;
          }
        }

        renderDiff(detail.diff || '');
        el('tab-report').textContent = detail.result || (isRunning ? '任务仍在运行中，完成后将在此展示干净的总结报告…' : '暂无独立报告输出。');
      }

      async function poll() {
        try {
          const query = selectedJobId ? ('?jobId=' + encodeURIComponent(selectedJobId)) : '';
          const res = await fetch(authUrl('/api/state' + query), { headers: authHeaders(false) });
          if (!res.ok) return;
          const data = await res.json();
          browserUrl = data.browserUrl || '';
          syncSettingsControls(data.settings, data.availableModels);
          syncProxyControls(data.settings, data.proxyInfo);

          const jobs = data.jobs || [];
          const runningCount = jobs.filter(j => j.status === 'running' || j.status === 'retrying').length;
          const pendingMergeCount = jobs.filter(j => j.status === 'awaiting_merge').length;

          globalPulse.dataset.busy = String(runningCount > 0);
          summaryPill.textContent = runningCount > 0
            ? ('运行中 ' + runningCount + ' · 总计 ' + jobs.length)
            : (pendingMergeCount > 0 ? ('待合并 ' + pendingMergeCount + ' · 总计 ' + jobs.length) : ('就绪 · 历史 ' + jobs.length));

          // Branch cleanliness indicator
          const branches = data.branches || [];
          const idleBranches = branches.filter(b => !b.active);
          const activeBranches = branches.filter(b => b.active);
          if (idleBranches.length > 0) {
            branchPill.className = 'pill warn';
            branchPill.textContent = '闲置 codex/* 分支: ' + idleBranches.length + ' 个待清';
            pruneBtn.hidden = false;
          } else if (activeBranches.length > 0) {
            branchPill.className = 'pill info';
            branchPill.textContent = '活跃隔离分支: ' + activeBranches.length + ' (合并后自动删)';
            pruneBtn.hidden = true;
          } else {
            branchPill.className = 'pill ok';
            branchPill.textContent = 'codex/* 废分支: 0 残留';
            pruneBtn.hidden = true;
          }

          if (jobs.length === 0) {
            jobsStrip.hidden = true;
            mainGrid.hidden = true;
            emptyState.hidden = false;
            return;
          }

          emptyState.hidden = true;
          jobsStrip.hidden = false;
          mainGrid.hidden = false;

          // Auto-follow newly launched job
          if (jobs[0].id !== latestSeenJobId) {
            latestSeenJobId = jobs[0].id;
            selectedJobId = jobs[0].id;
          } else if (!selectedJobId || !jobs.some(j => j.id === selectedJobId)) {
            selectedJobId = jobs[0].id;
          }

          jobsStrip.textContent = '';
          for (const j of jobs) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'job-chip';
            chip.dataset.active = String(j.id === selectedJobId);
            const top = document.createElement('div');
            top.className = 'job-chip-top';
            const modeSpan = document.createElement('span');
            const provider = providerFor(j);
            modeSpan.textContent = provider.host + ' → ' + provider.cli + ' · ' +
              (MODE_MAP[j.mode] || j.mode) + (j.isolation === 'worktree' ? ' · WT' : '');
            const timeSpan = document.createElement('span');
            timeSpan.className = 'mono';
            timeSpan.textContent = fmtElapsed(j.startedAt, j.finishedAt);
            top.append(modeSpan, timeSpan);

            const titleDiv = document.createElement('div');
            titleDiv.className = 'job-chip-title';
            titleDiv.textContent = j.title || j.id;

            const stInfo = STATUS_MAP[j.status] || { text: j.status };
            const subDiv = document.createElement('div');
            subDiv.style.fontSize = '10.5px';
            subDiv.style.color = 'var(--muted-foreground, #8b949e)';
            subDiv.textContent = stInfo.text;

            const modelDiv = document.createElement('div');
            modelDiv.className = 'mono';
            modelDiv.style.fontSize = '10px';
            modelDiv.style.color = '#a78bfa';
            modelDiv.textContent = modelLabel(j);

            chip.append(top, titleDiv, modelDiv, subDiv);
            chip.addEventListener('click', () => {
              selectedJobId = j.id;
              void poll();
            });
            jobsStrip.appendChild(chip);
          }

          if (data.selected && data.selected.meta?.id === selectedJobId) {
            renderDetail(data.selected);
          } else if (selectedJobId) {
            const r2 = await fetch(authUrl('/api/state?jobId=' + encodeURIComponent(selectedJobId)), { headers: authHeaders(false) });
            if (r2.ok) {
              const d2 = await r2.json();
              if (d2.selected) renderDetail(d2.selected);
            }
          }
        } catch {}
      }

      void poll();
      setInterval(poll, 1200);
    })();
  </script>
</body>
</html>`;
}

ensureDirs();
const sidecarPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
const sidecarToken = (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
const browserToken = randomBytes(16).toString('hex');
const preloadJs = findPreloadJs(process.env);
let browserUrl = '';

function isAuthorized(req, url) {
  if (url.pathname === '/preload.js') return true;
  const headerTok = req.headers['x-sidecar-token'];
  const provided = String((Array.isArray(headerTok) ? headerTok[0] : headerTok) || url.searchParams.get('token') || '');
  if (sidecarToken && safeTokenMatch(provided, sidecarToken)) return true;
  if (browserToken && safeTokenMatch(provided, browserToken)) return true;
  return false;
}

function makeRequestHandler() {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }

    if (!isAuthorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderControlTowerHtml());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const jobs = listJobs(25);
      const branches = scanCodexBranches();
      const targetId = url.searchParams.get('jobId') || jobs[0]?.id || null;
      let selected = null;
      if (targetId) {
        const meta = readJobMeta(targetId);
        if (meta) {
          selected = {
            meta,
            events: readJobEvents(targetId, 200),
            diff: computeJobDiff(meta),
            result: readJobResult(targetId)
          };
        }
      }
      const { proxyInfo } = await buildCodexChildEnv(process.env);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        jobs,
        branches,
        selected,
        browserUrl,
        settings: getCommanderSettings(),
        availableModels: listAvailableCodexModels(),
        proxyInfo
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        const saved = saveCommanderSettings({
          defaultModel: body.defaultModel,
          defaultEffort: body.defaultEffort,
          proxyMode: body.proxyMode,
          httpProxy: body.httpProxy,
          allProxy: body.allProxy
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, settings: saved }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/proxy-test') {
      try {
        const out = await testCodexConnectivity();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/merge') {
      try {
        const body = await readJsonBody(req);
        const out = mergeWorktreeJob(body.jobId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/discard') {
      try {
        const body = await readJsonBody(req);
        const out = discardJob(body.jobId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/abort') {
      try {
        const body = await readJsonBody(req);
        const out = abortJob(body.jobId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/resume') {
      try {
        const body = await readJsonBody(req);
        const out = await resumeJobInBackground(body.jobId, body.feedback || '');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/prune') {
      try {
        const out = pruneIdleCodexBranches();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };
}

const handler = makeRequestHandler();
const servers = [];

// 1. Bind Antigravity Aux Pane Sidecar port if launched by Antigravity Sidecar Host
if (Number.isInteger(sidecarPort) && sidecarPort > 0) {
  const s = createServer(handler);
  await new Promise((resolve, reject) => {
    s.once('error', reject);
    s.listen(sidecarPort, '127.0.0.1', resolve);
  });
  servers.push(s);
}

// 2. Also bind standalone browser port (prefers 18920, falls back to dynamic port so it never crashes)
async function startBrowserMirror(preferredPort = 18920) {
  const tryListen = port => new Promise((resolve, reject) => {
    const s = createServer(handler);
    s.once('error', err => reject(err));
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
  let srv;
  try {
    srv = await tryListen(preferredPort);
  } catch {
    srv = await tryListen(0);
  }
  const actualPort = srv.address().port;
  browserUrl = `http://127.0.0.1:${actualPort}/?token=${browserToken}`;
  writeFileSync(DASHBOARD_INFO_FILE, JSON.stringify({
    port: actualPort,
    browserUrl,
    pid: process.pid,
    startedAt: new Date().toISOString()
  }, null, 2));
  servers.push(srv);
}

await startBrowserMirror(18920);
console.log(`[codex-commander] Control Tower online: ${browserUrl}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const s of servers) {
      try { s.close(); } catch {}
    }
    process.exit(0);
  });
}
