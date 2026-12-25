import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalArgs, externalModel, requireProvider } from './providers.mjs';

export const CODEX_HOME_DIR = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
export const STATE_ROOT = join(CODEX_HOME_DIR, 'antigravity-commander');
export const JOBS_DIR = join(STATE_ROOT, 'jobs');
export const WORKTREES_DIR = join(STATE_ROOT, 'worktrees');
export const REPOS_REGISTRY_FILE = join(STATE_ROOT, 'repos.json');
export const DASHBOARD_INFO_FILE = join(STATE_ROOT, 'dashboard.json');
export const SETTINGS_FILE = join(STATE_ROOT, 'settings.json');

const ALL_EFFORTS_FALLBACK = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function readCodexGlobalDefaults() {
  const cfgPath = join(CODEX_HOME_DIR, 'config.toml');
  let model = '';
  let effort = 'high';
  if (existsSync(cfgPath)) {
    try {
      const lines = readFileSync(cfgPath, 'utf8').split('\n');
      let inSection = false;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[')) {
          inSection = true;
          continue;
        }
        if (!inSection) {
          const mModel = line.match(/^model\s*=\s*"([^"]+)"/);
          if (mModel) model = mModel[1].trim();
          const mEffort = line.match(/^model_reasoning_effort\s*=\s*"([^"]+)"/);
          if (mEffort) effort = mEffort[1].trim();
        }
      }
    } catch {}
  }
  if (!model) {
    const cachePath = join(CODEX_HOME_DIR, 'models_cache.json');
    if (existsSync(cachePath)) {
      try {
        const data = JSON.parse(readFileSync(cachePath, 'utf8'));
        const arr = Array.isArray(data) ? data : (Array.isArray(data?.models) ? data.models : []);
        const firstSlug = arr.find(m => m && (m.slug || m.id || m.name));
        if (firstSlug) model = String(firstSlug.slug || firstSlug.id || firstSlug.name).trim();
      } catch {}
    }
  }
  return { model, effort };
}

export function listAvailableCodexModels() {
  const cachePath = join(CODEX_HOME_DIR, 'models_cache.json');
  const globalDef = readCodexGlobalDefaults();
  const map = new Map();

  if (existsSync(cachePath)) {
    try {
      const data = JSON.parse(readFileSync(cachePath, 'utf8'));
      const arr = Array.isArray(data) ? data : (Array.isArray(data?.models) ? data.models : []);
      for (const m of arr) {
        if (!m || typeof m !== 'object') continue;
        const slug = String(m.slug || m.id || m.name || '').trim();
        if (!slug) continue;
        const rawLevels = m.supported_reasoning_levels || m.reasoning_efforts || [];
        const efforts = rawLevels
          .map(e => (typeof e === 'object' && e ? e.effort : e))
          .filter(Boolean)
          .map(String);
        map.set(slug, {
          slug,
          efforts: efforts.length ? efforts : ALL_EFFORTS_FALLBACK
        });
      }
    } catch {}
  }

  if (globalDef.model && !map.has(globalDef.model)) {
    map.set(globalDef.model, { slug: globalDef.model, efforts: ALL_EFFORTS_FALLBACK });
  }
  return Array.from(map.values());
}

export function clampEffortForModel(modelSlug, desiredEffort, catalog = null) {
  const models = catalog || listAvailableCodexModels();
  const found = models.find(m => m.slug === modelSlug);
  const allowed = found?.efforts?.length ? found.efforts : ALL_EFFORTS_FALLBACK;
  if (desiredEffort && allowed.includes(desiredEffort)) return desiredEffort;
  return allowed[allowed.length - 1] || desiredEffort || 'high';
}

export function detectMacSystemProxy() {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('scutil', ['--proxy'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const getVal = key => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    const httpEn = getVal('HTTPEnable') === '1';
    const httpsEn = getVal('HTTPSEnable') === '1';
    const socksEn = getVal('SOCKSEnable') === '1';
    const httpProxy = httpsEn
      ? `http://${getVal('HTTPSProxy')}:${getVal('HTTPSPort')}`
      : (httpEn ? `http://${getVal('HTTPProxy')}:${getVal('HTTPPort')}` : '');
    const allProxy = socksEn
      ? `socks5://${getVal('SOCKSProxy')}:${getVal('SOCKSPort')}`
      : '';
    if (!httpProxy && !allProxy) return null;
    return { httpProxy: httpProxy || allProxy, allProxy };
  } catch {
    return null;
  }
}

export function checkProxyPortOpen(proxyUrl, timeoutMs = 450) {
  return new Promise(resolve => {
    if (!proxyUrl) { resolve(false); return; }
    let host = '127.0.0.1';
    let port = 0;
    try {
      const u = new URL(proxyUrl);
      host = u.hostname || '127.0.0.1';
      port = Number(u.port);
    } catch {
      resolve(false);
      return;
    }
    if (!port) { resolve(false); return; }
    const sock = createConnection({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

export function getCommanderSettings() {
  ensureDirs();
  const globalDef = readCodexGlobalDefaults();
  const catalog = listAvailableCodexModels();
  let saved = {};
  if (existsSync(SETTINGS_FILE)) {
    try { saved = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) || {}; } catch {}
  }
  const defaultModel = String(saved.defaultModel || globalDef.model).trim();
  const rawEffort = String(saved.defaultEffort || globalDef.effort).trim();
  const defaultEffort = clampEffortForModel(defaultModel, rawEffort, catalog);

  const proxyMode = ['custom', 'auto', 'inherit'].includes(saved.proxyMode)
    ? saved.proxyMode
    : 'auto';
  const detectedSys = detectMacSystemProxy();
  const httpProxy = typeof saved.httpProxy === 'string'
    ? saved.httpProxy.trim()
    : (detectedSys?.httpProxy || 'http://127.0.0.1:7890');
  const allProxy = typeof saved.allProxy === 'string'
    ? saved.allProxy.trim()
    : (detectedSys?.allProxy || '');
  const noProxy = typeof saved.noProxy === 'string' && saved.noProxy.trim()
    ? saved.noProxy.trim()
    : '127.0.0.1,localhost,::1';

  if (!existsSync(SETTINGS_FILE) || !saved.proxyMode) {
    const init = {
      ...saved,
      defaultModel,
      defaultEffort,
      proxyMode,
      httpProxy,
      allProxy,
      noProxy,
      updatedAt: new Date().toISOString()
    };
    try { writeFileSync(SETTINGS_FILE, JSON.stringify(init, null, 2)); } catch {}
  }

  return {
    defaultModel,
    defaultEffort,
    proxyMode,
    httpProxy,
    allProxy,
    noProxy,
    codexConfigModel: globalDef.model,
    codexConfigEffort: globalDef.effort,
    updatedAt: saved.updatedAt || null
  };
}

export function saveCommanderSettings({
  defaultModel,
  defaultEffort,
  proxyMode,
  httpProxy,
  allProxy,
  noProxy
} = {}) {
  ensureDirs();
  const current = getCommanderSettings();
  const catalog = listAvailableCodexModels();
  const nextModel = String(defaultModel || current.defaultModel).trim();
  const desiredEffort = String(defaultEffort || current.defaultEffort).trim();
  const nextEffort = clampEffortForModel(nextModel, desiredEffort, catalog);
  const nextProxyMode = ['custom', 'auto', 'inherit'].includes(proxyMode)
    ? proxyMode
    : current.proxyMode;
  const nextHttpProxy = httpProxy !== undefined ? String(httpProxy).trim() : current.httpProxy;
  const nextAllProxy = allProxy !== undefined ? String(allProxy).trim() : current.allProxy;
  const nextNoProxy = (noProxy !== undefined && String(noProxy).trim())
    ? String(noProxy).trim()
    : current.noProxy;

  const next = {
    defaultModel: nextModel,
    defaultEffort: nextEffort,
    proxyMode: nextProxyMode,
    httpProxy: nextHttpProxy,
    allProxy: nextAllProxy,
    noProxy: nextNoProxy,
    updatedAt: new Date().toISOString()
  };
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2));
  return { ...getCommanderSettings(), ...next };
}

export async function buildCodexChildEnv(baseEnv = process.env) {
  const settings = getCommanderSettings();
  const env = { ...baseEnv, FORCE_COLOR: '0' };

  let targetHttp = '';
  let targetAll = '';
  let modeLabel = settings.proxyMode;

  if (settings.proxyMode === 'custom') {
    targetHttp = settings.httpProxy;
    targetAll = settings.allProxy;
  } else if (settings.proxyMode === 'auto') {
    const sys = detectMacSystemProxy();
    if (sys) {
      targetHttp = sys.httpProxy;
      targetAll = sys.allProxy;
    }
  }

  if (settings.proxyMode === 'inherit' || (!targetHttp && !targetAll)) {
    return {
      env,
      proxyInfo: {
        mode: settings.proxyMode,
        active: false,
        httpProxy: env.HTTPS_PROXY || env.https_proxy || '',
        reachable: true,
        warning: ''
      }
    };
  }

  const probeUrl = targetHttp || targetAll;
  const reachable = await checkProxyPortOpen(probeUrl);

  // Strip Antigravity's single-cert temporary MITM CA bundle variables when switching off its local proxy port,
  // otherwise Rust/curl/Python inside Codex reject real Cloudflare certificates!
  const MITM_CA_VARS = [
    'SSL_CERT_FILE',
    'CURL_CA_BUNDLE',
    'REQUESTS_CA_BUNDLE',
    'GIT_SSL_CAINFO',
    'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
    'AWS_CA_BUNDLE',
    'PIP_CERT',
    'NODE_EXTRA_CA_CERTS',
    'npm_config_cafile'
  ];
  for (const key of MITM_CA_VARS) {
    const val = String(env[key] || '');
    if (val.includes('proxy_cert_')) {
      delete env[key];
    }
  }

  if (reachable) {
    if (targetHttp) {
      env.http_proxy = targetHttp;
      env.https_proxy = targetHttp;
      env.HTTP_PROXY = targetHttp;
      env.HTTPS_PROXY = targetHttp;
    }
    if (targetAll) {
      env.all_proxy = targetAll;
      env.ALL_PROXY = targetAll;
    } else {
      delete env.all_proxy;
      delete env.ALL_PROXY;
    }
    env.no_proxy = settings.noProxy;
    env.NO_PROXY = settings.noProxy;
    return {
      env,
      proxyInfo: {
        mode: modeLabel,
        active: true,
        httpProxy: targetHttp,
        allProxy: targetAll,
        reachable: true,
        warning: ''
      }
    };
  }

  // Configured proxy port is NOT open! Clear broken Antigravity non-TUN local proxy too so TUN/direct has a chance, and emit explicit warning.
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
    delete env[k];
  }
  return {
    env,
    proxyInfo: {
      mode: modeLabel,
      active: false,
      httpProxy: targetHttp,
      allProxy: targetAll,
      reachable: false,
      warning: `本地代理端口未监听 (${probeUrl})！请确认梯子软件（如 Clash 7897 端口）已开启，目前已回退至系统直连/TUN。`
    }
  };
}

export async function testCodexConnectivity() {
  const started = Date.now();
  const { env, proxyInfo } = await buildCodexChildEnv(process.env);
  return new Promise(resolve => {
    const child = spawn(
      'curl',
      ['-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '8', 'https://chatgpt.com'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('close', code => {
      const status = Number(out.trim()) || 0;
      const latencyMs = Date.now() - started;
      resolve({
        ok: code === 0 && status >= 200 && status < 500,
        httpStatus: status,
        latencyMs,
        proxyInfo,
        error: code === 0 ? '' : (err.trim() || `curl exited ${code}`)
      });
    });
    child.on('error', e => {
      resolve({ ok: false, httpStatus: 0, latencyMs: Date.now() - started, proxyInfo, error: e.message });
    });
  });
}

export function resolveEffectiveModelAndEffort({ modelFlag, effortFlag } = {}) {
  const settings = getCommanderSettings();
  const catalog = listAvailableCodexModels();
  const hasModelOverride = typeof modelFlag === 'string' && modelFlag.trim().length > 0;
  const hasEffortOverride = typeof effortFlag === 'string' && effortFlag.trim().length > 0;
  const model = hasModelOverride ? modelFlag.trim() : settings.defaultModel;
  const rawEffort = hasEffortOverride ? effortFlag.trim() : settings.defaultEffort;
  const reasoningEffort = clampEffortForModel(model, rawEffort, catalog);
  return {
    model,
    reasoningEffort,
    isCustomOverride: hasModelOverride || hasEffortOverride,
    defaultModel: settings.defaultModel,
    defaultEffort: settings.defaultEffort
  };
}

export function ensureDirs() {
  mkdirSync(JOBS_DIR, { recursive: true });
  mkdirSync(WORKTREES_DIR, { recursive: true });
}

export function resolveCodexBin() {
  if (process.env.CODEX_BIN && existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  const isWin = process.platform === 'win32';
  const pathSep = isWin ? ';' : ':';
  const binNames = isWin ? ['codex.cmd', 'codex.exe', 'codex'] : ['codex'];
  const pathDirs = (process.env.PATH || '').split(pathSep).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of binNames) {
      const p = join(dir, name);
      if (existsSync(p)) return p;
    }
  }
  const candidates = isWin
    ? [
        process.env.APPDATA && join(process.env.APPDATA, 'npm', 'codex.cmd'),
        join(homedir(), '.local', 'bin', 'codex.exe')
      ].filter(Boolean)
    : [
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        join(homedir(), '.npm-global', 'bin', 'codex'),
        join(homedir(), '.local', 'bin', 'codex'),
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
      ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'codex';
}

export function runGit(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trimEnd();
  } catch (err) {
    if (allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

export function getGitRepoInfo(targetDir) {
  const abs = resolve(targetDir);
  const root = runGit(abs, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!root) return null;
  const branch = runGit(root, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true }) || 'HEAD';
  const head = runGit(root, ['rev-parse', 'HEAD'], { allowFail: true }) || '';
  registerRepo(root);
  return { root, branch, head };
}

export function registerRepo(repoRoot) {
  ensureDirs();
  let list = [];
  if (existsSync(REPOS_REGISTRY_FILE)) {
    try { list = JSON.parse(readFileSync(REPOS_REGISTRY_FILE, 'utf8')); } catch {}
  }
  if (!Array.isArray(list)) list = [];
  if (!list.includes(repoRoot)) {
    list.unshift(repoRoot);
    list = list.slice(0, 30);
    writeFileSync(REPOS_REGISTRY_FILE, JSON.stringify(list, null, 2));
  }
}

export function getRegisteredRepos() {
  if (!existsSync(REPOS_REGISTRY_FILE)) return [];
  try {
    const list = JSON.parse(readFileSync(REPOS_REGISTRY_FILE, 'utf8'));
    return Array.isArray(list) ? list.filter(p => existsSync(p)) : [];
  } catch {
    return [];
  }
}

export function slugify(input, fallback = 'task') {
  const ascii = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return ascii || fallback;
}

export function makeJobId() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}-${rand}`;
}

export function jobDir(jobId) {
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(jobId)) throw new Error('无效的任务 ID。');
  return join(JOBS_DIR, jobId);
}

export function readJobMeta(jobId) {
  const file = join(jobDir(jobId), 'meta.json');
  if (!existsSync(file)) return null;
  try {
    let rawText = '';
    for (let i = 0; i < 3; i++) {
      try {
        rawText = readFileSync(file, 'utf8');
        if (rawText) break;
      } catch {}
    }
    const meta = JSON.parse(rawText);
    const childAlive = Boolean(meta.pid && isPidAlive(meta.pid));
    const guardianAlive = Boolean(meta.guardianPid && isPidAlive(meta.guardianPid));
    const anyAlive = childAlive || guardianAlive;

    // Self-heal if an earlier race marked status 'failed' while the process is actually alive!
    if (meta.status === 'failed' && anyAlive) {
      meta.status = (meta.round && meta.round > 1) ? 'retrying' : 'running';
      writeJobMeta(jobId, meta);
    }

    // Reconcile stale "running" / "retrying" status ONLY if PIDs were assigned and both are now dead
    if (meta.status === 'running' || meta.status === 'retrying') {
      const ageMs = Date.now() - Date.parse(meta.updatedAt || meta.startedAt || 0);
      const justBooting = !meta.pid && !meta.guardianPid && ageMs < 15000;
      if (!anyAlive && !justBooting && (meta.pid || meta.guardianPid || ageMs >= 15000)) {
        const resFile = join(jobDir(jobId), 'result.md');
        const hasResult = existsSync(resFile) && statSync(resFile).size > 0;
        if (hasResult && meta.mode === 'exec') {
          meta.status = 'qa_checking';
        } else if (hasResult) {
          meta.status = 'completed';
        } else {
          meta.status = 'failed';
        }
        meta.pid = null;
        meta.guardianPid = null;
        meta.updatedAt = new Date().toISOString();
        meta.finishedAt = meta.finishedAt || meta.updatedAt;
        writeJobMeta(jobId, meta);
      }
    }

    meta.provider ||= 'codex';
    if (meta.provider === 'codex' && (!meta.model || !meta.reasoningEffort)) {
      const def = getCommanderSettings();
      meta.model = meta.model || def.defaultModel;
      meta.reasoningEffort = meta.reasoningEffort || def.defaultEffort;
    }
    return meta;
  } catch {
    return null;
  }
}

export function writeJobMeta(jobId, meta) {
  const dir = jobDir(jobId);
  mkdirSync(dir, { recursive: true });
  meta.updatedAt = new Date().toISOString();
  const target = join(dir, 'meta.json');
  const tmp = join(dir, `meta.json.tmp.${process.pid}.${Date.now()}`);
  writeFileSync(tmp, JSON.stringify(meta, null, 2));
  renameSync(tmp, target);
  return meta;
}

export function updateJobMeta(jobId, patch) {
  const cur = readJobMeta(jobId);
  if (!cur) throw new Error(`Job not found: ${jobId}`);
  const next = typeof patch === 'function' ? patch(cur) : { ...cur, ...patch };
  return writeJobMeta(jobId, next);
}

export function appendJobEvent(jobId, event) {
  const dir = jobDir(jobId);
  mkdirSync(dir, { recursive: true });
  const record = {
    at: new Date().toISOString(),
    ...event
  };
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(record) + '\n');
  return record;
}

export function readJobEvents(jobId, limit = 250) {
  const file = join(jobDir(jobId), 'events.jsonl');
  if (!existsSync(file)) return [];
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const slice = lines.slice(-limit);
    return slice.map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function readJobResult(jobId) {
  const file = join(jobDir(jobId), 'result.md');
  if (!existsSync(file)) return '';
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

export function listJobs(limit = 30) {
  ensureDirs();
  if (!existsSync(JOBS_DIR)) return [];
  const ids = readdirSync(JOBS_DIR)
    .filter(name => existsSync(join(JOBS_DIR, name, 'meta.json')))
    .sort()
    .reverse()
    .slice(0, limit);
  return ids.map(id => readJobMeta(id)).filter(Boolean);
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createIsolatedWorktree({ repoRoot, jobId, slug }) {
  ensureDirs();
  const repoName = slugify(basename(repoRoot), 'repo');
  const shortId = jobId.slice(-4);
  const branchName = `codex/${slugify(slug, 'work')}-${shortId}`;
  const worktreePath = join(WORKTREES_DIR, `${repoName}-${jobId}`);
  runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);
  return { branchName, worktreePath };
}

export function destroyWorktreeAndBranch({ repoRoot, worktreePath, branchName }) {
  const cleaned = { worktreeRemoved: false, branchDeleted: false };
  if (worktreePath && existsSync(worktreePath)) {
    if (repoRoot && existsSync(repoRoot)) {
      runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], { allowFail: true });
    }
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
    cleaned.worktreeRemoved = !existsSync(worktreePath);
  } else {
    cleaned.worktreeRemoved = true;
  }
  if (repoRoot && existsSync(repoRoot)) {
    runGit(repoRoot, ['worktree', 'prune'], { allowFail: true });
    if (branchName && branchName.startsWith('codex/')) {
      const out = runGit(repoRoot, ['branch', '-D', branchName], { allowFail: true });
      const check = runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`], { allowFail: true });
      cleaned.branchDeleted = !check || Boolean(out);
    }
  }
  return cleaned;
}

export function computeJobDiff(meta) {
  if (!meta) return '';
  if (meta.status === 'merged' || meta.status === 'discarded') {
    const saved = join(jobDir(meta.id), 'final.diff');
    if (existsSync(saved)) {
      try { return readFileSync(saved, 'utf8'); } catch {}
    }
    return '';
  }
  const targetCwd = (meta.isolation === 'worktree' && meta.worktreePath && existsSync(meta.worktreePath))
    ? meta.worktreePath
    : meta.repoRoot;
  if (!targetCwd || !existsSync(targetCwd)) return '';

  const baseRef = meta.baseCommit || 'HEAD';
  let diff = runGit(targetCwd, ['diff', baseRef], { allowFail: true }) || '';

  // Also render newly created untracked files so live preview covers new files
  const untrackedRaw = runGit(targetCwd, ['ls-files', '--others', '--exclude-standard'], { allowFail: true }) || '';
  const untracked = untrackedRaw.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 20);
  for (const rel of untracked) {
    const abs = join(targetCwd, rel);
    try {
      const st = statSync(abs);
      if (st.isFile() && st.size <= 64 * 1024) {
        const content = readFileSync(abs, 'utf8');
        const plusLines = content.split('\n').map(l => `+${l}`).join('\n');
        diff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${content.split('\n').length} @@\n${plusLines}\n`;
      }
    } catch {}
  }
  return diff.trim();
}

export function mergeWorktreeJob(jobId) {
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error(`任务不存在: ${jobId}`);
  if (meta.isolation !== 'worktree') {
    throw new Error('该任务是在当前工作区原地执行的，无需 Worktree 合并。');
  }
  if (meta.status === 'merged') {
    return { ok: true, alreadyMerged: true, meta };
  }
  if ((meta.pid && isPidAlive(meta.pid)) || (meta.guardianPid && isPidAlive(meta.guardianPid))) {
    throw new Error('任务仍在运行中，请等待完成或先中止任务。');
  }
  const { repoRoot, worktreePath, branchName, baseBranch } = meta;
  if (!repoRoot || !existsSync(repoRoot)) {
    throw new Error(`找不到主仓库路径: ${repoRoot}`);
  }

  // Save snapshot of final diff before destroying worktree
  const finalDiff = computeJobDiff(meta);
  if (finalDiff) {
    writeFileSync(join(jobDir(jobId), 'final.diff'), finalDiff);
  }

  // Stage & commit any uncommitted files inside the worktree onto codex/<branch>
  if (worktreePath && existsSync(worktreePath)) {
    const dirty = runGit(worktreePath, ['status', '--porcelain'], { allowFail: true });
    if (dirty && dirty.trim()) {
      runGit(worktreePath, ['add', '-A']);
      runGit(worktreePath, ['commit', '-m', `feat(codex): ${meta.title || jobId}`]);
    }
  }

  // Verify branch has commits ahead of baseBranch or current HEAD
  const currentBranch = runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true });
  if (baseBranch && currentBranch && currentBranch !== baseBranch && baseBranch !== 'HEAD') {
    runGit(repoRoot, ['checkout', baseBranch]);
  }

  const ahead = runGit(repoRoot, ['rev-list', '--count', `HEAD..${branchName}`], { allowFail: true });
  let mergeCommit = '';
  if (ahead && Number(ahead) > 0) {
    runGit(repoRoot, ['merge', '--no-ff', branchName, '-m', `Merge ${branchName}: ${meta.title || jobId}`]);
    mergeCommit = runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { allowFail: true }) || '';
  } else {
    mergeCommit = runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { allowFail: true }) || '';
  }

  // Immediately delete temporary worktree AND temporary branch!
  const cleaned = destroyWorktreeAndBranch({ repoRoot, worktreePath, branchName });

  const updated = updateJobMeta(jobId, {
    status: 'merged',
    mergeCommit,
    branchCleaned: cleaned.branchDeleted && cleaned.worktreeRemoved,
    finishedAt: new Date().toISOString()
  });

  appendJobEvent(jobId, {
    kind: 'system',
    label: '合并并清理完成',
    text: `已合并回 ${baseBranch || currentBranch} (${mergeCommit || '无新增提交'})，并自动销毁临时目录与分支 ${branchName}。`
  });

  return { ok: true, mergeCommit, cleaned, meta: updated };
}

export function discardJob(jobId) {
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error(`任务不存在: ${jobId}`);

  // Mark discarded FIRST so guardian will not trigger auto-heal
  updateJobMeta(jobId, { status: 'discarded' });
  if (meta.guardianPid && isPidAlive(meta.guardianPid)) {
    killJobProcess(meta.guardianPid);
  }
  if (meta.pid && isPidAlive(meta.pid)) {
    killJobProcess(meta.pid);
  }

  const finalDiff = computeJobDiff(meta);
  if (finalDiff) {
    writeFileSync(join(jobDir(jobId), 'final.diff'), finalDiff);
  }

  let cleaned = { worktreeRemoved: true, branchDeleted: true };
  if (meta.isolation === 'worktree') {
    cleaned = destroyWorktreeAndBranch({
      repoRoot: meta.repoRoot,
      worktreePath: meta.worktreePath,
      branchName: meta.branchName
    });
  }

  const updated = updateJobMeta(jobId, {
    status: 'discarded',
    pid: null,
    guardianPid: null,
    branchCleaned: cleaned.branchDeleted && cleaned.worktreeRemoved,
    finishedAt: new Date().toISOString()
  });

  appendJobEvent(jobId, {
    kind: 'system',
    label: '已丢弃并清理',
    text: meta.isolation === 'worktree'
      ? `已丢弃改动，并强制销毁临时工作树与分支 ${meta.branchName}。`
      : '已标记该任务为丢弃。'
  });

  return { ok: true, cleaned, meta: updated };
}

export function abortJob(jobId) {
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error(`任务不存在: ${jobId}`);

  // Mark aborted FIRST so guardian knows stop was user-initiated
  updateJobMeta(jobId, { status: 'aborted' });
  if (meta.guardianPid && isPidAlive(meta.guardianPid)) {
    killJobProcess(meta.guardianPid);
  }
  if (meta.pid && isPidAlive(meta.pid)) {
    killJobProcess(meta.pid);
  }
  const updated = updateJobMeta(jobId, {
    status: 'aborted',
    pid: null,
    guardianPid: null,
    finishedAt: new Date().toISOString()
  });
  appendJobEvent(jobId, {
    kind: 'error',
    label: '任务已中止',
    text: '已请求终止守护进程与执行工具。若包含会话 ID，可从原会话续跑。'
  });
  return { ok: true, meta: updated };
}

export function killJobProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    // dsh.cmd starts an additional Electron child on Windows.
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    } catch {}
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGTERM'); } catch {}
  setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }, 800).unref?.();
}

export function scanCodexBranches(extraRepoRoot = null) {
  const repos = new Set(getRegisteredRepos());
  if (extraRepoRoot && existsSync(extraRepoRoot)) repos.add(resolve(extraRepoRoot));
  const jobs = listJobs(60);
  for (const j of jobs) {
    if (j.repoRoot && existsSync(j.repoRoot)) repos.add(j.repoRoot);
  }

  const activeBranches = new Set(
    jobs
      .filter(j => ['running', 'qa_checking', 'retrying', 'awaiting_merge'].includes(j.status) && j.branchName)
      .map(j => `${j.repoRoot}::${j.branchName}`)
  );

  const items = [];
  for (const repoRoot of repos) {
    const raw = runGit(
      repoRoot,
      ['for-each-ref', '--format=%(refname:short)|%(creatordate:iso8601)|%(subject)', 'refs/heads/codex/'],
      { allowFail: true }
    );
    if (!raw) continue;
    for (const line of raw.split('\n').filter(Boolean)) {
      const [branchName, createdAt, subject] = line.split('|');
      if (!branchName) continue;
      const isActive = activeBranches.has(`${repoRoot}::${branchName}`);
      items.push({
        repoRoot,
        repoName: basename(repoRoot),
        branchName,
        createdAt: createdAt || '',
        subject: subject || '',
        active: isActive
      });
    }
  }
  return items;
}

export function pruneIdleCodexBranches(extraRepoRoot = null) {
  const branches = scanCodexBranches(extraRepoRoot);
  const removed = [];
  const kept = [];
  const jobs = listJobs(60);

  for (const b of branches) {
    if (b.active) {
      kept.push(b);
      continue;
    }
    // Remove matching worktree dir if still mounted
    const wtList = runGit(b.repoRoot, ['worktree', 'list', '--porcelain'], { allowFail: true }) || '';
    const blocks = wtList.split('\n\n');
    for (const blk of blocks) {
      if (blk.includes(`branch refs/heads/${b.branchName}`)) {
        const m = blk.match(/^worktree\s+(.+)$/m);
        if (m && m[1] && m[1] !== b.repoRoot) {
          runGit(b.repoRoot, ['worktree', 'remove', '--force', m[1].trim()], { allowFail: true });
          if (existsSync(m[1].trim())) rmSync(m[1].trim(), { recursive: true, force: true });
        }
      }
    }
    runGit(b.repoRoot, ['worktree', 'prune'], { allowFail: true });
    runGit(b.repoRoot, ['branch', '-D', b.branchName], { allowFail: true });
    removed.push({ repoRoot: b.repoRoot, branchName: b.branchName });

    // Update any job meta referencing this branch
    for (const j of jobs) {
      if (j.repoRoot === b.repoRoot && j.branchName === b.branchName && !j.branchCleaned) {
        updateJobMeta(j.id, { branchCleaned: true });
      }
    }
  }

  return { removed, kept };
}

export function normalizeCodexJsonEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;

  // Thread / Session ID capture
  if (obj.type === 'thread.started' && obj.thread_id) {
    return { kind: 'session', sessionId: obj.thread_id, label: '会话已启动', text: `Codex Thread: ${obj.thread_id}` };
  }

  // Item events in codex exec --json (item.started / item.updated / item.completed)
  const item = obj.item || obj.msg || null;
  if (item && typeof item === 'object') {
    const iType = item.type || '';
    if (iType === 'reasoning' || iType === 'agent_reasoning') {
      if (obj.type === 'item.started') return null;
      const text = item.text || (Array.isArray(item.summary) ? item.summary.map(s => s.text || s).join('\n') : '');
      if (!text) return null;
      return { kind: 'thought', label: 'Codex 思考', text: String(text).slice(0, 1200) };
    }
    if (iType === 'command_execution' || iType === 'exec_command') {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : (item.command || '');
      if (obj.type === 'item.started') {
        return { kind: 'command', label: '执行命令', text: cmd };
      }
      if (obj.type === 'item.completed') {
        const code = item.exit_code ?? item.exitCode ?? 0;
        const out = String(item.aggregated_output || item.output || '').trim().slice(-600);
        return {
          kind: code === 0 ? 'command_done' : 'error',
          label: `命令退出 (${code})`,
          text: `${cmd}${out ? '\n' + out : ''}`
        };
      }
      return null;
    }
    if (iType === 'file_change' || iType === 'patch_apply') {
      const changes = Array.isArray(item.changes)
        ? item.changes.map(c => `${c.kind || 'edit'}: ${c.path || ''}`).join(', ')
        : (item.path || JSON.stringify(item).slice(0, 300));
      if (obj.type === 'item.completed' || !obj.type?.startsWith('item.')) {
        return { kind: 'file', label: '修改文件', text: changes };
      }
      return null;
    }
    if (iType === 'agent_message' || iType === 'message') {
      if (obj.type === 'item.started') return null;
      const text = item.text || (Array.isArray(item.content) ? item.content.map(c => c.text || '').join('\n') : '');
      if (!text) return null;
      return { kind: 'message', label: 'Codex 输出', text: String(text).slice(0, 2000) };
    }
  }

  if (obj.type === 'turn.completed' && obj.usage) {
    const inTok = obj.usage.input_tokens ?? 0;
    const outTok = obj.usage.output_tokens ?? 0;
    return { kind: 'usage', label: '轮次完成', text: `Token 消耗: 输入 ${inTok} / 输出 ${outTok}` };
  }

  if (obj.type === 'error' || obj.error) {
    const msg = obj.message || obj.error?.message || JSON.stringify(obj.error || obj);
    return { kind: 'error', label: '运行异常', text: String(msg).slice(0, 1000) };
  }

  return null;
}

export function resolvePythonBin() {
  if (process.platform === 'win32') {
    return 'python';
  }
  for (const p of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (existsSync(p)) return p;
  }
  return 'python3';
}

export function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitForJobCompletion(jobId, pollMs = 1200) {
  while (true) {
    const meta = readJobMeta(jobId);
    if (!meta) {
      return { code: 1, finalOutput: '', stderr: 'Job metadata missing', meta: null };
    }
    if (meta.status !== 'running' && meta.status !== 'retrying') {
      const finalOutput = readJobResult(jobId);
      const success = ['qa_checking', 'awaiting_merge', 'completed', 'merged'].includes(meta.status);
      const code = success ? (meta.exitCode ?? 0) : (meta.exitCode || 1);
      return { code, finalOutput, stderr: meta.error || '', meta };
    }
    await sleepMs(pollMs);
  }
}

export async function launchDetachedGuardian(options) {
  try {
    return await startGuardian(options);
  } catch (err) {
    const meta = readJobMeta(options.jobId);
    if (['running', 'retrying'].includes(meta?.status)) {
      updateJobMeta(options.jobId, { status: 'failed', exitCode: 1, error: err.message,
        pid: null, guardianPid: null, finishedAt: new Date().toISOString() });
      appendJobEvent(options.jobId, { kind: 'error', label: '启动失败', text: err.message });
    }
    throw err;
  }
}

async function startGuardian({
  provider = 'codex',
  jobId,
  cwd,
  args,
  promptText,
  resultFile,
  mode = 'exec',
  useWorktree = false,
  model = '',
  reasoningEffort = '',
  sessionId = '',
  autoHeal = true
}) {
  const codexBin = provider === 'codex' ? resolveCodexBin() : requireProvider(provider);
  const pythonBin = resolvePythonBin();
  const guardianScript = join(dirname(fileURLToPath(import.meta.url)), 'codex-guardian.py');
  const dir = jobDir(jobId);
  mkdirSync(dir, { recursive: true });

  // Only Codex consumes Commander proxy settings. Other CLIs inherit their normal environment.
  const { env: builtEnv, proxyInfo } = provider === 'codex'
    ? await buildCodexChildEnv(process.env)
    : { env: process.env, proxyInfo: { reachable: true } };
  if (proxyInfo.warning) {
    appendJobEvent(jobId, {
      kind: 'error',
      label: '代理端口未就绪警告',
      text: proxyInfo.warning
    });
  } else if (proxyInfo.active) {
    appendJobEvent(jobId, {
      kind: 'system',
      label: '代理隧道已挂载',
      text: `HTTP/HTTPS: ${proxyInfo.httpProxy}${proxyInfo.allProxy ? ` | ALL: ${proxyInfo.allProxy}` : ''}`
    });
  }

  // Pass the live environment to Python, never serialize credentials into run-spec.json.
  const envOverrides = { FORCE_COLOR: '0', COMMANDER_WORKER: provider };
  if (provider !== 'codex') {
    let patch, settings;
    if (provider === 'agy' && mode !== 'exec') {
      settings = join(dir, 'plan-settings.json');
      writeFileSync(settings, JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)'] } }));
    }
    if (provider === 'dsh') {
      envOverrides.DSH_PERMISSION_MODE = mode === 'exec' ? 'workspace-write' : 'read-only';
      if (!process.env.DEEPSEEK_API_KEY) {
        // Newer headless profiles disable desktop credentials. Enable the plugins for this job only.
        patch = join(dir, 'desktop-auth.yml');
        writeFileSync(patch, ['credentials', 'authorization', 'deepseek-account']
          .map(id => '- id: ' + id + '\n  disabled: false\n').join(''));
      }
    }
    args = externalArgs({ provider, mode, model, reasoningEffort, sessionId, patch, settings });
  }

  if (existsSync(resultFile)) rmSync(resultFile);
  const initialPrompt = join(dir, 'initial-prompt.txt');
  if (!existsSync(initialPrompt)) writeFileSync(initialPrompt, promptText || '', 'utf8');
  writeFileSync(join(dir, 'prompt.txt'), promptText || '', 'utf8');
  writeFileSync(join(dir, 'run-spec.json'), JSON.stringify({
    provider,
    codexBin,
    cwd,
    args,
    env: envOverrides,
    resultFile,
    mode,
    useWorktree,
    model,
    reasoningEffort,
    sessionId,
    autoHeal: provider === 'codex' && autoHeal
  }, null, 2));

  // Clear stale PIDs before spawning double-fork launcher
  updateJobMeta(jobId, { pid: null, guardianPid: null, daemonized: true,
    finishedAt: null, exitCode: null, error: null });

  await new Promise((resolvePromise, rejectPromise) => {
    const launcher = spawn(pythonBin, [guardianScript, '--job-dir', dir], {
      cwd,
      env: builtEnv,
      windowsHide: true,
      detached: true,
      stdio: 'ignore'
    });
    launcher.once('error', rejectPromise);
    if (process.platform === 'win32') {
      // Windows has no fork. The spawned process *is* the guardian, so never wait for its exit.
      launcher.once('spawn', () => {
        launcher.unref();
        resolvePromise();
      });
      return;
    }
    launcher.once('close', code => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`codex-guardian launcher exited with code ${code}`));
    });
  });

  // Give double-forked guardian up to 1.5s to register its PID in meta.json
  for (let i = 0; i < 15; i++) {
    const m = readJobMeta(jobId);
    if (m && (m.guardianPid || m.pid || m.status !== 'running' && m.status !== 'retrying')) {
      return m;
    }
    await sleepMs(100);
  }
  return readJobMeta(jobId);
}

export async function executeCodexStream({
  provider = 'codex',
  jobId,
  cwd,
  args,
  promptText,
  resultFile,
  mode = 'exec',
  useWorktree = false,
  model = '',
  reasoningEffort = '',
  sessionId = '',
  detach = false
}) {
  const launchedMeta = await launchDetachedGuardian({
    provider,
    jobId,
    cwd,
    args,
    promptText,
    resultFile,
    mode,
    useWorktree,
    model,
    reasoningEffort,
    sessionId
  });
  if (detach) {
    return { detached: true, code: launchedMeta?.status === 'failed' ? 1 : 0,
      finalOutput: '', stderr: launchedMeta?.error || '', meta: launchedMeta };
  }
  return waitForJobCompletion(jobId);
}

export async function resumeJobInBackground(jobId, feedbackText = '', overrides = {}) {
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error('找不到任务 ' + jobId);
  const { provider, sessionId } = meta;
  if (['running', 'retrying', 'merged', 'discarded'].includes(meta.status) ||
      isPidAlive(meta.pid) || isPidAlive(meta.guardianPid)) {
    throw new Error('当前状态不允许续跑 ' + meta.status);
  }
  if (provider !== 'codex') requireProvider(provider);
  if (meta.isolation === 'worktree' && (!meta.worktreePath || !existsSync(meta.worktreePath))) {
    throw new Error('原任务的 Worktree 已不存在，已停止续跑。');
  }
  const execCwd = meta.isolation === 'worktree' ? meta.worktreePath : meta.repoRoot;
  const nextRound = (['failed', 'aborted'].includes(meta.status) && (meta.round || 1) > 1)
    ? meta.round : (meta.round || 1) + 1;
  const promptBody = feedbackText.trim() || (meta.mode === 'exec'
    ? '请检查已有改动与测试状态，继续完成原任务并验证。'
    : '请继续完成原来的分析任务，禁止修改文件。');
  const modelFlag = overrides.model || meta.model || '';
  const effortFlag = overrides.effort || meta.reasoningEffort || '';
  const resumeModelCfg = provider === 'codex'
    ? resolveEffectiveModelAndEffort({ modelFlag, effortFlag })
    : externalModel(provider, modelFlag, effortFlag);

  // Do not attach to an unrelated worker's most recent conversation.
  const original = join(jobDir(jobId), 'initial-prompt.txt');
  const previous = join(jobDir(jobId), 'prompt.txt');
  const context = sessionId ? '' : (existsSync(original) ? readFileSync(original, 'utf8')
    : existsSync(previous) ? readFileSync(previous, 'utf8') : meta.contract?.goal || '');
  const promptText = [context, meta.mode === 'exec' ? '请执行以下返工要求。' : '仅分析，不修改文件。', promptBody]
    .filter(Boolean).join('\n\n');
  updateJobMeta(jobId, {
    status: 'retrying', round: nextRound, pid: null, guardianPid: null, daemonized: true,
    model: resumeModelCfg.model, reasoningEffort: resumeModelCfg.reasoningEffort,
    exitCode: null, error: null, finishedAt: null,
    qaHistory: [
      ...(meta.qaHistory || []),
      { round: meta.round || 1, passed: false, summary: promptBody.slice(0, 500), at: new Date().toISOString() }
    ]
  });
  appendJobEvent(jobId, { kind: 'qa', label: '恢复任务 · 第 ' + nextRound + ' 轮', text: promptBody });

  const resultFile = join(jobDir(jobId), 'result.md');
  const args = ['exec', '-s', meta.mode === 'exec' ? 'workspace-write' : 'read-only',
    '-c', 'approval_policy="never"'];
  if (sessionId) args.push('resume');
  args.push('--json');
  if (resumeModelCfg.model) args.push('-m', resumeModelCfg.model);
  if (resumeModelCfg.reasoningEffort) args.push('-c', 'model_reasoning_effort="' + resumeModelCfg.reasoningEffort + '"');
  args.push('-o', resultFile);
  if (!meta.baseCommit) args.push('--skip-git-repo-check');
  if (sessionId) args.push(sessionId);
  args.push('-');

  const updated = await launchDetachedGuardian({
    provider, jobId, cwd: execCwd, args, promptText, resultFile,
    mode: meta.mode || 'exec', useWorktree: meta.isolation === 'worktree',
    model: resumeModelCfg.model, reasoningEffort: resumeModelCfg.reasoningEffort,
    sessionId: sessionId || ''
  });
  return { ok: updated?.status !== 'failed', provider, jobId, round: nextRound, execCwd, meta: updated };
}
