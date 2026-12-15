#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ensureDirs,
  getGitRepoInfo,
  makeJobId,
  jobDir,
  writeJobMeta,
  updateJobMeta,
  readJobMeta,
  appendJobEvent,
  readJobResult,
  listJobs,
  createIsolatedWorktree,
  computeJobDiff,
  mergeWorktreeJob,
  discardJob,
  abortJob,
  scanCodexBranches,
  pruneIdleCodexBranches,
  executeCodexStream,
  getCommanderSettings,
  saveCommanderSettings,
  listAvailableCodexModels,
  resolveEffectiveModelAndEffort,
  testCodexConnectivity,
  waitForJobCompletion
} from '../../../lib/core.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { subcommand: positional[0] || 'help', positional: positional.slice(1), flags };
}

function buildContractPrompt({ title, goal, scope, boundaries, verifyCmd, extraPrompt }) {
  const sections = [
    `# Task Contract: ${title || 'Delegated Engineering Task'}`,
    goal ? `\n## 1. 目标 (Goal)\n${goal}` : '',
    scope ? `\n## 2. 允许修改范围 (Allowed Scope)\n${scope}` : '',
    boundaries ? `\n## 3. 边界与红线约束 (Strict Boundaries)\n${boundaries}` : '',
    verifyCmd ? `\n## 4. 自检与验收命令 (Verification Command)\n请在完成修改后自行运行以下命令确认通过：\n\`${verifyCmd}\`` : '',
    extraPrompt ? `\n## 5. 补充上下文 (Context)\n${extraPrompt}` : '',
    `\n## 6. 交付输出要求\n最后请简洁汇总：(1) 修改了哪些文件及原因；(2) 验证命令的真实运行结果；(3) 残余风险或注意事项。`
  ].filter(Boolean);
  return sections.join('\n');
}

function buildAdversarialPrompt({ focus, base }) {
  return [
    `你现在处于【Adversarial Red-Team Review（红蓝对抗挑刺审查）】只读模式。`,
    `重要原则：`,
    `1. 严禁修改任何文件、严禁替作者打圆场或软化问题。`,
    `2. 默认持怀疑态度，重点挑战当前实现的架构假设、并发/状态竞态、异常回滚漏洞、边界输入、安全隐患以及测试盲区。`,
    base ? `3. 对比基准分支：${base}。` : `3. 重点审查当前工作区尚未提交的改动及关联上下文。`,
    focus ? `\n【用户指定的重点质疑方向（原样保留，不可弱化）】：\n${focus}` : '',
    `\n请按严重程度（P0 致命缺陷 / P1 架构或逻辑漏洞 / P2 边界与可维护性隐患）输出高信噪比、带具体文件路径与行号证据的挑刺报告；如果没有实质性缺陷，明确说明已核查过哪些风险面。`
  ].filter(Boolean).join('\n');
}

async function cmdExec(flags) {
  const targetRepo = resolve(flags.cwd || process.cwd());
  const gitInfo = getGitRepoInfo(targetRepo);
  if (!gitInfo && flags.worktree) {
    throw new Error(`目标目录不是 Git 仓库，无法开启 Worktree 隔离: ${targetRepo}`);
  }

  const useWorktree = Boolean(flags.worktree) && Boolean(gitInfo);
  const jobId = makeJobId();
  const title = flags.title || flags.goal?.slice(0, 40) || 'Codex 编码任务';
  const slug = flags.slug || title;

  let worktreePath = null;
  let branchName = null;
  let execCwd = gitInfo ? gitInfo.root : targetRepo;

  if (useWorktree) {
    const wt = createIsolatedWorktree({ repoRoot: gitInfo.root, jobId, slug });
    worktreePath = wt.worktreePath;
    branchName = wt.branchName;
    execCwd = worktreePath;
  }

  const contract = {
    goal: flags.goal || flags.prompt || '',
    scope: flags.scope || '按目标需求定位关联模块',
    boundaries: flags.boundaries || '保持不相关代码不变，不要引入未声明的外部依赖',
    verifyCmd: flags.verify || ''
  };

  const modelCfg = resolveEffectiveModelAndEffort({
    modelFlag: typeof flags.model === 'string' ? flags.model : '',
    effortFlag: typeof flags.effort === 'string' ? flags.effort : ''
  });

  const meta = writeJobMeta(jobId, {
    id: jobId,
    title,
    mode: 'exec',
    isolation: useWorktree ? 'worktree' : 'in-place',
    status: 'running',
    round: 1,
    maxRounds: 3,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    isCustomOverride: modelCfg.isCustomOverride,
    repoRoot: gitInfo ? gitInfo.root : targetRepo,
    baseBranch: gitInfo ? gitInfo.branch : '',
    baseCommit: gitInfo ? gitInfo.head : '',
    worktreePath,
    branchName,
    branchCleaned: false,
    pid: null,
    startedAt: new Date().toISOString(),
    contract,
    qaHistory: []
  });

  appendJobEvent(jobId, {
    kind: 'system',
    label: 'Antigravity 下发任务契约',
    text: `${useWorktree ? `已在独立 Worktree (${branchName})` : '已在当前工作区'} 启动任务：${title}\n模型配置：${modelCfg.model} · ${modelCfg.reasoningEffort}${modelCfg.isCustomOverride ? ' (单次指定)' : ' (默认)'}`
  });

  const promptText = buildContractPrompt({
    title,
    ...contract,
    extraPrompt: flags.context || ''
  });
  const resultFile = join(jobDir(jobId), 'result.md');

  const args = [
    'exec',
    '--json',
    '-s', 'workspace-write',
    '--trust',
    '-c', 'approval_policy="never"'
  ];
  if (modelCfg.model) args.push('-m', modelCfg.model);
  if (modelCfg.reasoningEffort) args.push('-c', `model_reasoning_effort="${modelCfg.reasoningEffort}"`);
  args.push('-o', resultFile);
  if (!gitInfo) args.push('--skip-git-repo-check');
  args.push('-');

  const detach = Boolean(flags.detach);
  const res = await executeCodexStream({
    jobId,
    cwd: execCwd,
    args,
    promptText,
    resultFile,
    mode: 'exec',
    useWorktree,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    detach
  });

  if (res.detached) {
    console.log(JSON.stringify({
      ok: true,
      detached: true,
      jobId,
      guardianPid: res.meta?.guardianPid || null,
      pid: res.meta?.pid || null,
      status: res.meta?.status || 'running',
      isolation: meta.isolation,
      model: modelCfg.model,
      reasoningEffort: modelCfg.reasoningEffort,
      execCwd,
      branchName,
      worktreePath
    }, null, 2));
    return;
  }

  const finalMeta = readJobMeta(jobId) || meta;

  console.log(JSON.stringify({
    ok: res.code === 0,
    jobId,
    status: finalMeta.status,
    isolation: finalMeta.isolation,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    execCwd,
    branchName,
    worktreePath,
    summary: res.finalOutput
  }, null, 2));

  if (res.code !== 0) process.exitCode = 1;
}

async function cmdResume(flags) {
  const jobId = flags.job;
  if (!jobId) throw new Error('必须传入 --job <jobId>');
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error(`找不到任务: ${jobId}`);

  const nextRound = (meta.status === 'failed' && (meta.round || 1) > 1)
    ? meta.round
    : (meta.round || 1) + 1;
  const feedback = flags.feedback || flags.prompt;
  if (!feedback) throw new Error('必须传入 --feedback "<质检失败原因与返工指令>"');

  const execCwd = (meta.isolation === 'worktree' && meta.worktreePath && existsSync(meta.worktreePath))
    ? meta.worktreePath
    : meta.repoRoot;

  const qaEntry = {
    round: meta.round || 1,
    passed: false,
    summary: feedback.slice(0, 500),
    at: new Date().toISOString()
  };

  const resumeModelCfg = resolveEffectiveModelAndEffort({
    modelFlag: typeof flags.model === 'string' ? flags.model : (meta.model || ''),
    effortFlag: typeof flags.effort === 'string' ? flags.effort : (meta.reasoningEffort || '')
  });

  updateJobMeta(jobId, {
    status: 'retrying',
    round: nextRound,
    pid: null,
    guardianPid: null,
    model: resumeModelCfg.model,
    reasoningEffort: resumeModelCfg.reasoningEffort,
    qaHistory: [...(meta.qaHistory || []), qaEntry]
  });

  appendJobEvent(jobId, {
    kind: 'qa',
    label: `Antigravity 质检打回（进入第 ${nextRound} 轮）`,
    text: feedback
  });

  const resultFile = join(jobDir(jobId), 'result.md');
  const args = [
    'exec',
    '-s', 'workspace-write',
    '-c', 'approval_policy="never"',
    'resume',
    '--json',
    '--trust'
  ];
  if (resumeModelCfg.model) args.push('-m', resumeModelCfg.model);
  if (resumeModelCfg.reasoningEffort) args.push('-c', `model_reasoning_effort="${resumeModelCfg.reasoningEffort}"`);
  args.push('-o', resultFile);
  if (meta.sessionId) {
    args.push(meta.sessionId);
  } else {
    args.push('--last');
  }
  args.push('-');

  const detach = Boolean(flags.detach);
  const res = await executeCodexStream({
    jobId,
    cwd: execCwd,
    args,
    promptText: `【Antigravity 质检打回返工 - 第 ${nextRound} 轮】\n请针对以下失败问题修复代码并重新验证：\n\n${feedback}`,
    resultFile,
    mode: meta.mode || 'exec',
    useWorktree: meta.isolation === 'worktree',
    model: resumeModelCfg.model,
    reasoningEffort: resumeModelCfg.reasoningEffort,
    sessionId: meta.sessionId || '',
    detach
  });

  if (res.detached) {
    console.log(JSON.stringify({
      ok: true,
      detached: true,
      jobId,
      round: nextRound,
      guardianPid: res.meta?.guardianPid || null,
      status: res.meta?.status || 'retrying',
      execCwd
    }, null, 2));
    return;
  }

  const updated = readJobMeta(jobId) || meta;

  console.log(JSON.stringify({
    ok: res.code === 0,
    jobId,
    round: nextRound,
    status: updated.status,
    execCwd,
    summary: res.finalOutput
  }, null, 2));

  if (res.code !== 0) process.exitCode = 1;
}

function cmdQaPass(flags) {
  const jobId = flags.job;
  if (!jobId) throw new Error('必须传入 --job <jobId>');
  const meta = readJobMeta(jobId);
  if (!meta) throw new Error(`找不到任务: ${jobId}`);

  const note = flags.note || '自动化测试与代码边界核查全部通过';
  const nextStatus = meta.isolation === 'worktree' ? 'awaiting_merge' : 'completed';

  const updated = updateJobMeta(jobId, {
    status: nextStatus,
    qaHistory: [
      ...(meta.qaHistory || []),
      { round: meta.round || 1, passed: true, summary: note, at: new Date().toISOString() }
    ],
    finishedAt: nextStatus === 'completed' ? new Date().toISOString() : null
  });

  appendJobEvent(jobId, {
    kind: 'qa',
    label: 'Antigravity 质检通过',
    text: meta.isolation === 'worktree'
      ? `${note}。现在可以在右侧控制塔点击「合并回主分支并删临时分支」，或在对话中确认合并。`
      : note
  });

  console.log(JSON.stringify({ ok: true, jobId, status: updated.status, branchName: updated.branchName }, null, 2));
}

async function cmdReviewOrChallenge(mode, flags) {
  const targetRepo = resolve(flags.cwd || process.cwd());
  const gitInfo = getGitRepoInfo(targetRepo);
  const execCwd = gitInfo ? gitInfo.root : targetRepo;
  const jobId = makeJobId();
  const isChallenge = mode === 'challenge';
  const title = flags.title || (isChallenge ? '红蓝对抗挑刺审查' : 'Codex 只读代码审查');
  const modelCfg = resolveEffectiveModelAndEffort({
    modelFlag: typeof flags.model === 'string' ? flags.model : '',
    effortFlag: typeof flags.effort === 'string' ? flags.effort : ''
  });

  writeJobMeta(jobId, {
    id: jobId,
    title,
    mode,
    isolation: 'read-only',
    status: 'running',
    round: 1,
    maxRounds: 1,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    isCustomOverride: modelCfg.isCustomOverride,
    repoRoot: execCwd,
    baseBranch: flags.base || (gitInfo ? gitInfo.branch : ''),
    baseCommit: gitInfo ? gitInfo.head : '',
    worktreePath: null,
    branchName: null,
    branchCleaned: true,
    pid: null,
    startedAt: new Date().toISOString(),
    contract: {
      goal: isChallenge
        ? (flags.focus || '以怀疑论视角全面挑战当前改动的架构假设、边界漏洞与潜在风险')
        : (flags.focus || '常规代码缺陷、可读性与边界条件审查'),
      scope: flags.base ? `对比基准分支 ${flags.base}` : '当前工作区未提交改动与相关模块',
      boundaries: '严格只读（Read-Only），严禁修改任何文件，原样输出发现的问题',
      verifyCmd: ''
    },
    qaHistory: []
  });

  appendJobEvent(jobId, {
    kind: 'system',
    label: isChallenge ? '启动红蓝对抗挑刺 (Read-Only)' : '启动只读代码审查',
    text: `${flags.focus ? `重点审查方向：${flags.focus}` : '全面扫描当前仓库改动'}\n模型配置：${modelCfg.model} · ${modelCfg.reasoningEffort}${modelCfg.isCustomOverride ? ' (单次指定)' : ' (默认)'}`
  });

  const resultFile = join(jobDir(jobId), 'result.md');
  let args;
  let promptText = '';

  if (!isChallenge && !flags.focus) {
    // Native codex exec review for clean standard diff review
    args = [
      'exec', 'review',
      '--json',
      '--trust'
    ];
    if (modelCfg.model) args.push('-m', modelCfg.model);
    if (modelCfg.reasoningEffort) args.push('-c', `model_reasoning_effort="${modelCfg.reasoningEffort}"`);
    args.push('-o', resultFile);
    if (flags.base) {
      args.push('--base', String(flags.base));
    } else {
      args.push('--uncommitted');
    }
  } else {
    // Full steerable read-only exec so custom focus / adversarial challenge framing is never rejected or diluted!
    args = [
      'exec',
      '--json',
      '-s', 'read-only',
      '--trust',
      '-c', 'approval_policy="never"'
    ];
    if (modelCfg.model) args.push('-m', modelCfg.model);
    if (modelCfg.reasoningEffort) args.push('-c', `model_reasoning_effort="${modelCfg.reasoningEffort}"`);
    args.push('-o', resultFile);
    if (!gitInfo) args.push('--skip-git-repo-check');
    args.push('-');
    promptText = isChallenge
      ? buildAdversarialPrompt({ focus: flags.focus, base: flags.base })
      : `请以只读模式对当前仓库进行严谨的代码审查${flags.base ? `（对比基准 ${flags.base}）` : '（重点检查 git status / git diff 中的未提交改动）'}。\n重点关注：${flags.focus}\n严禁修改任何文件，请直接给出带文件与行号的问题清单。`;
  }

  const detach = Boolean(flags.detach);
  const res = await executeCodexStream({
    jobId,
    cwd: execCwd,
    args,
    promptText,
    resultFile,
    mode,
    useWorktree: false,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    detach
  });

  if (res.detached) {
    console.log(JSON.stringify({
      ok: true,
      detached: true,
      jobId,
      mode,
      guardianPid: res.meta?.guardianPid || null,
      model: modelCfg.model,
      reasoningEffort: modelCfg.reasoningEffort,
      status: res.meta?.status || 'running'
    }, null, 2));
    return;
  }

  const updated = readJobMeta(jobId) || { status: res.code === 0 ? 'completed' : 'failed' };

  console.log(JSON.stringify({
    ok: res.code === 0,
    jobId,
    mode,
    model: modelCfg.model,
    reasoningEffort: modelCfg.reasoningEffort,
    status: updated.status,
    report: res.finalOutput
  }, null, 2));

  if (res.code !== 0) process.exitCode = 1;
}

async function main() {
  ensureDirs();
  const { subcommand, flags } = parseArgs(process.argv.slice(2));

  switch (subcommand) {
    case 'exec':
      await cmdExec(flags);
      break;
    case 'resume':
      await cmdResume(flags);
      break;
    case 'qa-pass':
      cmdQaPass(flags);
      break;
    case 'review':
      await cmdReviewOrChallenge('review', flags);
      break;
    case 'challenge':
      await cmdReviewOrChallenge('challenge', flags);
      break;
    case 'merge': {
      if (!flags.job) throw new Error('必须传入 --job <jobId>');
      const out = mergeWorktreeJob(flags.job);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    case 'discard': {
      if (!flags.job) throw new Error('必须传入 --job <jobId>');
      const out = discardJob(flags.job);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    case 'abort': {
      if (!flags.job) throw new Error('必须传入 --job <jobId>');
      const out = abortJob(flags.job);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    case 'branches': {
      const items = scanCodexBranches(flags.cwd || null);
      console.log(JSON.stringify({ branches: items }, null, 2));
      break;
    }
    case 'prune': {
      const out = pruneIdleCodexBranches(flags.cwd || null);
      console.log(JSON.stringify(out, null, 2));
      break;
    }
    case 'config': {
      const hasMutation = flags['default-model'] || flags['default-effort'] || flags['proxy-mode'] || flags['http-proxy'] !== undefined || flags['all-proxy'] !== undefined;
      if (hasMutation) {
        const saved = saveCommanderSettings({
          defaultModel: typeof flags['default-model'] === 'string' ? flags['default-model'] : undefined,
          defaultEffort: typeof flags['default-effort'] === 'string' ? flags['default-effort'] : undefined,
          proxyMode: typeof flags['proxy-mode'] === 'string' ? flags['proxy-mode'] : undefined,
          httpProxy: typeof flags['http-proxy'] === 'string' ? flags['http-proxy'] : undefined,
          allProxy: typeof flags['all-proxy'] === 'string' ? flags['all-proxy'] : undefined
        });
        console.log(JSON.stringify({ ok: true, settings: saved }, null, 2));
      } else {
        console.log(JSON.stringify({
          settings: getCommanderSettings(),
          availableModels: listAvailableCodexModels()
        }, null, 2));
      }
      break;
    }
    case 'wait': {
      if (!flags.job) throw new Error('必须传入 --job <jobId>');
      const res = await waitForJobCompletion(flags.job);
      console.log(JSON.stringify({
        ok: res.code === 0,
        jobId: flags.job,
        status: res.meta?.status,
        isolation: res.meta?.isolation,
        branchName: res.meta?.branchName,
        worktreePath: res.meta?.worktreePath,
        summary: res.finalOutput
      }, null, 2));
      if (res.code !== 0) process.exitCode = 1;
      break;
    }
    case 'netcheck': {
      const res = await testCodexConnectivity();
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'status': {
      if (flags.job) {
        const meta = readJobMeta(flags.job);
        console.log(JSON.stringify({
          meta,
          result: readJobResult(flags.job),
          diffPreview: computeJobDiff(meta).slice(0, 6000)
        }, null, 2));
      } else {
        console.log(JSON.stringify({
          jobs: listJobs(15),
          branches: scanCodexBranches(flags.cwd || null)
        }, null, 2));
      }
      break;
    }
    default:
      console.log(`Usage: node codex-ctl.mjs <exec|resume|wait|qa-pass|review|challenge|merge|discard|abort|branches|prune|config|netcheck|status> [--flags]`);
  }
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
