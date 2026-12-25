import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ctl = fileURLToPath(new URL('../skills/codex-commander/scripts/codex-ctl.mjs', import.meta.url));

// Exercise the actual launcher, stdin, JSON event parsers and persisted job state offline.
const fakeWorker = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [provider, ...args] = process.argv.slice(2);
const raw = readFileSync(0, 'utf8');
const prompt = provider === 'agy' ? JSON.parse(raw).message.content : raw;
const permission = process.env.DSH_PERMISSION_MODE;
const cwd = process.cwd();
appendFileSync(join(process.env.TEST_ROOT, provider + '.jsonl'),
  JSON.stringify({ args, prompt, permission, cwd }) + '\n');
const sessionId = 'session-' + provider;
const answer = provider + ' 答复\n第二行';
const emit = data => console.log(JSON.stringify(data));
if (provider === 'codex') {
  emit({ type: 'thread.started', thread_id: sessionId });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
} else if (provider === 'agy') {
  emit({ event: 'init', conversation_id: sessionId });
  emit({ event: 'result', result: { status: 'SUCCESS', response: answer, conversation_id: sessionId } });
} else {
  emit({ type: 'session', sessionId });
  if (prompt.includes('FAIL_DSH')) {
    emit({ type: 'final', sessionId, reason: { kind: 'error', error: { message: 'offline failure' } } });
    process.exitCode = 1;
  } else {
    if (permission === 'workspace-write') writeFileSync('output.txt', prompt);
    emit({ type: 'final', sessionId, text: answer, reason: { kind: 'completed' } });
  }
}
`;

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'commander CLI ')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(root, 'repo');
  const home = join(root, 'codex home');
  mkdirSync(repo);
  mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), 'model = "codex-only"\nmodel_reasoning_effort = "high"\n');
  writeFileSync(join(root, 'worker.mjs'), fakeWorker);
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home,
    TEST_ROOT: root, TEST_NODE: process.execPath, GIT_CONFIG_NOSYSTEM: '1',
    DSH_PERMISSION_MODE: 'danger-full-access'
  };
  for (const key of ['COMMANDER_WORKER', 'DEEPSEEK_API_KEY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
    delete env[key];
  }
  for (const provider of ['agy', 'dsh', 'codex']) {
    const win = process.platform === 'win32';
    const exe = join(root, provider + (win ? '.cmd' : ''));
    const script = win
      ? '@echo off\r\n"%TEST_NODE%" "%~dp0worker.mjs" ' + provider + ' %*\r\n'
      : '#!/bin/sh\nexec "$TEST_NODE" "$TEST_ROOT/worker.mjs" ' + provider + ' "$@"\n';
    writeFileSync(exe, script, { mode: 0o755 });
    env[provider.toUpperCase() + '_BIN'] = exe;
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'base');
  function run(args, exit = 0) {
    const res = spawnSync(process.execPath, [ctl, ...args], {
      cwd: repo, encoding: 'utf8', env, timeout: 30000, windowsHide: true
    });
    if (res.error) throw res.error;
    assert.equal(res.status, exit, res.stderr + res.stdout);
    return JSON.parse(res.stdout || res.stderr);
  }
  function calls(name) {
    return readFileSync(join(root, name + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }
  return { repo, home, run, calls, env, git };
}

test('ask both sends multiline text only on stdin and keeps independent model and session settings', t => {
  const { run, calls, home } = fixture(t);
  const prompt = '中文 "quoted" & | (test) %PATH%\nsecond line > file';
  const { ok, results } = run(['ask', '--provider', 'both', '--prompt', prompt]);
  assert.equal(ok, true);
  assert.deepEqual(results.map(r => r.provider).sort(), ['agy', 'dsh']);
  assert.notEqual(results[0].jobId, results[1].jobId);
  for (const { provider, jobId, status, summary } of results) {
    assert.equal(status, 'completed');
    assert.equal(summary, provider + ' 答复\n第二行');
    const job = join(home, 'antigravity-commander', 'jobs', jobId);
    const meta = JSON.parse(readFileSync(join(job, 'meta.json'), 'utf8'));
    assert.equal(meta.sessionId, 'session-' + provider);
    assert.equal(meta.provider, provider);
    assert.ok(!meta.model && !meta.reasoningEffort);
    const [call] = calls(provider);
    assert.ok(call.prompt.includes(prompt));
    assert.ok(!call.args.some(s => s.includes('quoted') || s.includes('codex-only')));
    if (provider === 'agy') {
      assert.equal(call.args[call.args.indexOf('--mode') + 1], 'plan');
      assert.ok(!call.args.includes('--effort'));
    } else {
      assert.equal(call.permission, 'read-only');
      assert.equal(call.args.at(-1), '-');
    }
  }
});

test('DSH worktree execution, status, resume, wait and QA share a single job and session', t => {
  const { repo, run, calls } = fixture(t);
  const first = run(['exec', '--provider', 'dsh', '--goal', 'write a test file', '--worktree']);
  assert.equal(first.status, 'qa_checking');
  const job = ['--job', first.jobId];
  const { meta, diffPreview } = run(['status', ...job]);
  assert.equal(meta.provider, 'dsh');
  assert.equal(meta.isolation, 'worktree');
  assert.match(diffPreview, /output\.txt/);
  assert.ok(!existsSync(join(repo, 'output.txt')));
  const retry = run(['resume', ...job, '--feedback', 'fix boundary cases']);
  assert.equal(retry.jobId, first.jobId);
  assert.equal(retry.round, 2);
  const runs = calls('dsh');
  assert.equal(runs.length, 2);
  for (const call of runs) {
    assert.equal(call.permission, 'workspace-write');
    assert.equal(realpathSync(call.cwd), realpathSync(meta.worktreePath));
  }
  assert.match(runs[1].prompt, /fix boundary cases/);
  assert.equal(runs[1].args[runs[1].args.indexOf('--session-id') + 1], 'session-dsh');
  assert.equal(run(['wait', ...job]).summary, 'dsh 答复\n第二行');
  assert.equal(run(['qa-pass', ...job]).status, 'awaiting_merge');
});

test('one provider failing does not remove the successful answer from both', t => {
  const { run } = fixture(t);
  const { ok, results } = run(['ask', '--provider', 'both', '--prompt', 'FAIL_DSH'], 1);
  assert.equal(ok, false);
  assert.equal(results.find(r => r.provider === 'agy').summary, 'agy 答复\n第二行');
  assert.equal(results.find(r => r.provider === 'dsh').status, 'failed');
});

test('auto detection respects binary overrides and never switches providers on resume', t => {
  const { run, calls, env, home } = fixture(t);
  const first = run(['ask', '--provider', 'auto', '--prompt', 'first question', '--detach']);
  assert.equal(first.provider, 'agy');
  assert.equal(first.detached, true);
  const job = ['--job', first.jobId];
  assert.equal(run(['wait', ...job]).status, 'completed');
  run(['resume', ...job, '--feedback', 'explain why']);
  const second = calls('agy')[1];
  assert.equal(second.args[second.args.indexOf('--conversation') + 1], 'session-agy');
  assert.equal(second.args[second.args.indexOf('--mode') + 1], 'plan');
  env.AGY_BIN = join(home, 'missing');
  const available = run(['providers']).providers.filter(p => p.available);
  assert.deepEqual(available.map(p => p.provider), ['dsh']);
  const automatic = run(['ask', '--prompt', 'second question']);
  assert.equal(automatic.provider, 'dsh');
});

test('legacy exec still targets Codex, including resume of jobs created without provider metadata', t => {
  const { run, calls, home } = fixture(t);
  const first = run(['exec', '--goal', 'exercise the old command']);
  assert.equal(first.provider, 'codex');
  assert.equal(first.status, 'qa_checking');
  const path = join(home, 'antigravity-commander', 'jobs', first.jobId, 'meta.json');
  const meta = JSON.parse(readFileSync(path));
  delete meta.provider;
  writeFileSync(path, JSON.stringify(meta));
  const next = run(['resume', '--job', first.jobId, '--feedback', 'correct this']);
  assert.equal(next.provider, 'codex');
  const [initial, resume] = calls('codex');
  assert.ok(initial.args.includes('workspace-write'));
  assert.ok(initial.args.includes('codex-only'));
  assert.ok(resume.args.includes('session-codex'));
  assert.ok(!resume.args.includes('--last'));
});

test('agy review takes a bounded Git snapshot, accepts a focus file, and denies shell and writes', t => {
  const { repo, run, calls, git } = fixture(t);
  writeFileSync(join(repo, 'example.js'), 'return x - y\n');
  writeFileSync(join(repo, '.env.local'), 'redacted\n');
  git('add', 'example.js', '.env.local');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'sample');
  writeFileSync(join(repo, 'example.js'), 'return x + y\n');
  writeFileSync(join(repo, '.env.local'), 'keep-this-private\n');
  const focus = join(repo, 'question.txt');
  writeFileSync(focus, 'does this still subtract?');
  const res = run(['review', '--provider', 'agy', '--prompt-file', focus]);
  const [call] = calls('agy');
  assert.match(call.prompt, /does this still subtract/);
  assert.ok(call.prompt.includes('+return x + y'));
  assert.ok(!call.prompt.includes('keep-this-private'));
  const settings = JSON.parse(readFileSync(call.args[call.args.indexOf('--settings') + 1]));
  assert.deepEqual(settings.permissions.deny, ['write_file(*)', 'command(*)']);
  assert.equal(res.report, res.summary);
});

test('dsh authentication stays in the child environment and worktree dispatch rejects duplicate writers', t => {
  const { run, calls, home, env } = fixture(t);
  env.DEEPSEEK_API_KEY = 'test-value-only';
  const first = run(['challenge', '--provider', 'dsh', '--focus', 'check changes']);
  const [worker] = calls('dsh');
  assert.ok(!worker.args.includes('--patch'));
  const spec = readFileSync(join(home, 'antigravity-commander', 'jobs', first.jobId, 'run-spec.json'), 'utf8');
  assert.ok(!spec.includes(env.DEEPSEEK_API_KEY));
  assert.match(run(['exec', '--provider', 'both', '--goal', 'edit'], 1).error, /worktree/);
  assert.match(run(['resume', '--provider', 'agy', '--job', first.jobId, '--feedback', 'retry'], 1).error, /续跑/);
  env.COMMANDER_WORKER = 'dsh';
  assert.match(run(['ask', '--provider', 'agy', '--prompt', 'nested'], 1).error, /递归/);
});
