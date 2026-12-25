#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalProviders, findProvider } from './lib/providers.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const home = process.env.CODEX_HOME || join(homedir(), '.codex');
const dest = resolve(home, 'skills', 'agy-dsh');
const owner = 'hjzts/antigravity-codex-commander';
const marker = '.commander-install.json';
const skill = ['SKILL.md', 'agents/openai.yaml'];
const runtime = ['lib/codex-guardian.py', 'skills/codex-commander/scripts/codex-ctl.mjs'];
const modulePath = /^lib\/[\w.-]+\.mjs$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stat = file => lstatSync(file, { throwIfNoEntry: false });

function payload() {
  const modules = readdirSync(join(source, 'lib')).map(name => 'lib/' + name)
    .filter(name => modulePath.test(name));
  if (!modules.includes('lib/core.mjs')) throw new Error('Missing lib/core.mjs');
  return new Map([...skill, ...runtime, ...modules].map(name => {
    const path = skill.includes(name) ? join(source, 'codex', 'agy-dsh', name) : join(source, name);
    if (!stat(path)?.isFile()) throw new Error(`Missing source file: ${path}`);
    return [name, readFileSync(path)];
  }));
}

function installedFiles() {
  const dir = stat(dest);
  if (!dir) return {};
  const file = join(dest, marker);
  if (dir.isDirectory() && stat(file)?.isFile()) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.owner === owner && data.files && typeof data.files === 'object') return data.files;
  }
  throw new Error(`Refusing to modify an unmanaged skill: ${dest}`);
}

function replaceFile(path, bytes) {
  const tmp = path + '.tmp.' + process.pid;
  writeFileSync(tmp, bytes, { flag: 'wx' });
  try { renameSync(tmp, path); }
  catch (err) { unlinkSync(tmp); throw err; }
}

function install(uninstall) {
  const old = installedFiles();
  const files = uninstall ? new Map() : payload();
  const names = new Set([...Object.keys(old), ...files.keys()]);
  const dirs = new Set([dest]);

  // Check the complete update before writing. A manifest cannot authorize arbitrary paths.
  for (const name of names) {
    if (![...skill, ...runtime].includes(name) && !modulePath.test(name)) {
      throw new Error(`Unexpected installation entry: ${name}`);
    }
    const path = join(dest, name);
    for (let dir = dirname(path); dir !== dest; dir = dirname(dir)) {
      dirs.add(dir);
      const info = stat(dir);
      if (info && !info.isDirectory()) throw new Error(`Unexpected installation directory: ${dir}`);
    }
    const info = stat(path);
    if (info && (!info.isFile() || hash(readFileSync(path)) !== old[name])) {
      throw new Error(`Refusing to replace an untracked or edited file: ${path}`);
    }
  }

  const manifest = join(dest, marker);
  if (!uninstall) {
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const hashes = {};
    for (const [name, bytes] of files) {
      hashes[name] = hash(bytes);
      replaceFile(join(dest, name), bytes);
    }
    // A sandboxed Codex process can have a different HKCU and an older PATH.
    // Save paths only in the per-user installation, never in the source tree.
    const binaries = Object.fromEntries(externalProviders.map(name => [name, findProvider(name)]));
    replaceFile(manifest, JSON.stringify({ owner, files: hashes, binaries }, null, 2));
  }
  for (const name of Object.keys(old)) {
    const path = join(dest, name);
    if (!files.has(name) && stat(path)) unlinkSync(path);
  }
  if (uninstall) {
    if (stat(manifest)) unlinkSync(manifest);
    // Never recursively remove the skill folder, even when it has our marker.
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      if (stat(dir) && !readdirSync(dir).length) rmdirSync(dir);
    }
  }
  console.log(`${uninstall ? 'Uninstalled' : 'Installed'} agy-dsh at ${dest}`);
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--uninstall')) {
    throw new Error('Usage: node install-codex.mjs [--uninstall]');
  }
  install(args[0] === '--uninstall');
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
