import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const labels = { codex: 'Codex', agy: 'Antigravity', dsh: 'DeepSeek Harness' };
export const externalProviders = ['agy', 'dsh'];

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Codex Desktop can still have the PATH from before the desktop CLI was registered.
function windowsUserValue(key, name) {
  try {
    const reg = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const raw = execFileSync(reg, ['query', key, '/v', name], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000
    });
    return raw.match(/\sREG_(?:EXPAND_)?SZ\s+(.+)/i)?.[1].trim();
  } catch {
    return null;
  }
}

export function findProvider(provider, env = process.env) {
  if (!externalProviders.includes(provider)) throw new Error('不支持的执行工具 ' + provider);
  const override = env[provider.toUpperCase() + '_BIN'];
  if (override) return executable(override) ? resolve(override) : null;
  const win = process.platform === 'win32';
  const names = win ? [provider + '.exe', provider + '.cmd'] : [provider];
  const home = homedir();
  const dirs = (env.PATH || env.Path || '').split(delimiter).map(d => d.replace(/^"|"$/g, ''));
  dirs.push(join(home, '.local', 'bin'));
  if (win) {
    if (provider === 'agy') {
      if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'agy', 'bin'));
      dirs.push(join(home, 'AppData', 'Local', 'agy', 'bin'));
    } else {
      if (env.APPDATA) dirs.push(join(env.APPDATA, 'npm'));
      dirs.push(join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'));
    }
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'));
  }
  for (const dir of new Set(dirs.filter(isAbsolute))) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (executable(candidate)) return candidate;
    }
  }
  if (win && provider === 'dsh') {
    const registered = windowsUserValue('HKCU\\Software\\DeepSeekHarness\\Command', 'Directory');
    const path = windowsUserValue('HKCU\\Environment', 'Path') || '';
    for (const dir of [registered, ...path.split(';')]) {
      if (dir && isAbsolute(dir) && executable(join(dir, 'dsh.cmd'))) return join(dir, 'dsh.cmd');
    }
  }
  // Only consult the skill's own install manifest, never the project's cwd.
  try {
    const manifest = new URL('../.commander-install.json', import.meta.url);
    const saved = JSON.parse(readFileSync(manifest, 'utf8'));
    const path = saved.binaries?.[provider];
    if (saved.owner === 'hjzts/antigravity-codex-commander' &&
        typeof path === 'string' && isAbsolute(path) && executable(path)) return path;
  } catch {
    // Source checkouts and the Antigravity plugin do not have an install manifest.
  }
  return null;
}

export function requireProvider(provider) {
  const bin = findProvider(provider);
  if (!bin) throw new Error('未找到 ' + labels[provider] + '，请检查 PATH 或配置 ' + provider.toUpperCase() + '_BIN。');
  return bin;
}

export function selectProviders(requested, mode) {
  if (requested === 'both') {
    if (mode === 'exec') throw new Error('并行编码请对 agy 和 dsh 分别使用 exec --worktree，避免同时写入同一工作区。');
    return externalProviders;
  }
  if (requested === 'auto') {
    const available = externalProviders.find(p => findProvider(p));
    if (!available) throw new Error('没有找到 agy 或 dsh。请运行 providers 检查路径。');
    return [available];
  }
  if (requested === 'codex' || externalProviders.includes(requested)) return [requested];
  throw new Error('--provider 需要指定 codex、agy、dsh、auto 或 both。');
}

export function externalModel(provider, model = '', reasoningEffort = '') {
  if (provider === 'dsh' && (model || reasoningEffort)) {
    throw new Error('dsh 使用自己的 headless 模型配置，不支持 --model 或 --effort。');
  }
  if (reasoningEffort && !['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(reasoningEffort)) {
    throw new Error('agy 不支持该 --effort 档位。');
  }
  return { model, reasoningEffort, isCustomOverride: Boolean(model || reasoningEffort) };
}

export function externalArgs({ provider, mode, model, reasoningEffort, sessionId, patch, settings }) {
  if (sessionId && !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,200}$/.test(sessionId)) {
    throw new Error('无效的会话 ID。');
  }
  if (provider === 'dsh') {
    const args = ['headless'];
    if (patch) args.push('--patch', patch);
    args.push('--json');
    if (sessionId) args.push('--session-id', sessionId);
    return [...args, '-'];
  }
  if (provider !== 'agy') throw new Error('预期 agy 或 dsh。');
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--print-timeout', '15m'];
  // agy ignores --mode when slash-command expansion is disabled.
  if (mode === 'exec') args.push('--mode', 'accept-edits');
  else args.push('--mode', 'plan', '--settings', settings);
  if (model) args.push('--model', model);
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  if (sessionId) args.push('--conversation', sessionId);
  return args;
}
