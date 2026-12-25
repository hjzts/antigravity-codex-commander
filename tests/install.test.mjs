import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ctl = 'skills/codex-commander/scripts/codex-ctl.mjs';
const oldSkill = 'skills/codex-commander/SKILL.md';
const write = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
};
const read = file => readFileSync(file, 'utf8');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'commander 安装 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'codex home');
  const dest = join(home, 'skills', 'agy-dsh');
  const script = join(root, 'install-codex.mjs');
  copyFileSync(new URL('../install-codex.mjs', import.meta.url), script);
  write(join(root, 'lib/providers.mjs'), read(new URL('../lib/providers.mjs', import.meta.url)));
  for (const path of ['codex/agy-dsh/SKILL.md', 'codex/agy-dsh/agents/openai.yaml', ctl,
    'lib/core.mjs', 'lib/extra.mjs', 'lib/codex-guardian.py', 'lib/ignore.env', oldSkill]) {
    write(join(root, path), path);
  }
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: tmpdir(), encoding: 'utf8', env: {
        ...process.env, CODEX_HOME: home, AGY_BIN: process.execPath, DSH_BIN: process.execPath
      }
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
  };
  return { home, root, dest, run };
}

test('install, update and remove the standalone Codex skill without touching settings or jobs', t => {
  const { home, root, dest, run } = fixture(t);
  const log = join(home, 'antigravity-commander', 'jobs', 'one', 'result.md');
  const config = join(home, 'config.toml');
  write(log, 'prior job');
  write(config, 'user settings');
  run();
  run();
  assert.equal(read(join(dest, 'SKILL.md')), 'codex/agy-dsh/SKILL.md');
  assert.equal(read(join(dest, 'agents/openai.yaml')), 'codex/agy-dsh/agents/openai.yaml');
  assert.equal(JSON.parse(read(join(dest, '.commander-install.json'))).binaries.dsh, process.execPath);
  for (const file of [ctl, 'lib/core.mjs', 'lib/extra.mjs', 'lib/codex-guardian.py']) {
    assert.equal(read(join(dest, file)), file);
  }
  assert.ok(!existsSync(join(dest, oldSkill)));
  assert.ok(!existsSync(join(dest, 'lib/ignore.env')));
  unlinkSync(join(root, 'lib/extra.mjs'));
  write(join(root, ctl), 'new version');
  run();
  assert.equal(read(join(dest, ctl)), 'new version');
  assert.ok(!existsSync(join(dest, 'lib/extra.mjs')));
  run('--uninstall');
  run('--uninstall');
  assert.ok(!existsSync(dest));
  assert.equal(read(log), 'prior job');
  assert.equal(read(config), 'user settings');
});

test('never replace or remove an unmanaged skill or edited installation', t => {
  const { dest, run } = fixture(t);
  const file = join(dest, 'SKILL.md');
  write(file, 'my skill');
  assert.throws(() => run(), /unmanaged/);
  assert.throws(() => run('--uninstall'), /unmanaged/);
  assert.equal(read(file), 'my skill');
  unlinkSync(file);
  rmSync(dest, { recursive: true });
  run();
  write(file, 'my edits');
  assert.throws(() => run(), /edited/);
  assert.throws(() => run('--uninstall'), /edited/);
  assert.equal(read(file), 'my edits');
});

test('uninstall leaves unrelated files in a managed directory untouched', t => {
  const { dest, run } = fixture(t);
  run();
  const extra = join(dest, 'lib/user.txt');
  write(extra, 'user file');
  run('--uninstall');
  assert.equal(read(extra), 'user file');
  assert.ok(!existsSync(join(dest, 'SKILL.md')));
});

test('reject a tampered manifest', t => {
  const { dest, run } = fixture(t);
  run();
  const marker = join(dest, '.commander-install.json');
  const modified = JSON.parse(read(marker));
  modified.files['../../config.toml'] = 'bad';
  write(marker, JSON.stringify(modified));
  assert.throws(() => run('--uninstall'), /Unexpected installation entry/);
});

test('reject a linked subdirectory', t => {
  const { dest, home, run } = fixture(t);
  run();
  const external = join(home, 'elsewhere');
  mkdirSync(external);
  const agents = join(dest, 'agents');
  rmSync(agents, { recursive: true });
  try {
    symlinkSync(external, agents, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('Directory links require additional permissions');
    throw err;
  }
  assert.throws(() => run(), /Unexpected installation directory/);
  assert.ok(!existsSync(join(external, 'openai.yaml')));
});
