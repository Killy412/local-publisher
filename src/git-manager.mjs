// Branch management for the repositories used by release targets: status, fetch,
// fast-forward update and branch switching. Deliberately no force/reset operations.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { collapseHome } from './config.mjs';

const GIT_TIMEOUT_MS = 180_000;
const locks = new Set(); // repo dirs with a git operation in progress

function git(dir, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      // Never block on credential prompts in a background service.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' },
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        timedOut: Boolean(err?.killed),
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
      });
    });
  });
}

export function isRepoLocked(dirAbs) {
  return locks.has(path.resolve(dirAbs));
}

// Source folders to scan for repositories: the parent folders of the target repositories, plus
// the optional top-level "repoRoots" of the config.
export function sourceRoots(targets, extraRoots = []) {
  const roots = new Set(extraRoots.filter(Boolean).map((r) => path.resolve(r)));
  for (const t of targets) if (t.projectDirAbs) roots.add(path.dirname(path.resolve(t.projectDirAbs)));
  return [...roots];
}

// Unique repositories referenced by targets (projectDir) and their extraRepos, followed by every
// other Git repository found directly inside `roots` (those have an empty usedBy).
export function collectRepos(targets, roots = []) {
  const byDir = new Map();
  const add = (dirAbs, dirDisplay, targetName) => {
    if (!dirAbs) return;
    const key = path.resolve(dirAbs);
    if (!byDir.has(key)) byDir.set(key, { dirAbs: key, dir: dirDisplay || collapseHome(key), usedBy: [] });
    const entry = byDir.get(key);
    if (targetName && !entry.usedBy.includes(targetName)) entry.usedBy.push(targetName);
  };
  for (const t of targets) {
    add(t.projectDirAbs, t.projectDir, t.name);
    for (const r of t.extraRepos || []) add(r.dirAbs, r.dir, `${t.name}（关联）`);
  }
  for (const root of roots) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const dir = path.join(root, name);
      if (!name.startsWith('.') && fs.existsSync(path.join(dir, '.git'))) add(dir, collapseHome(dir), null);
    }
  }
  const usedIds = new Set();
  return [...byDir.values()]
    .map((r) => {
      let id = path.basename(r.dirAbs) || 'repo';
      for (let i = 2; usedIds.has(id); i += 1) id = `${path.basename(r.dirAbs)}-${i}`;
      usedIds.add(id);
      return { id, name: path.basename(r.dirAbs), ...r };
    })
    .sort((a, b) => (b.usedBy.length > 0) - (a.usedBy.length > 0) || a.name.localeCompare(b.name));
}

export async function repoStatus(repo) {
  const base = { id: repo.id, name: repo.name, dir: repo.dir, usedBy: repo.usedBy, busy: isRepoLocked(repo.dirAbs) };
  if (!fs.existsSync(repo.dirAbs)) return { ...base, ok: false, error: '目录不存在' };

  const [branch, upstream, dirty, last] = await Promise.all([
    git(repo.dirAbs, ['branch', '--show-current']),
    git(repo.dirAbs, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
    git(repo.dirAbs, ['status', '--porcelain', '--untracked-files=no']),
    git(repo.dirAbs, ['log', '-1', '--format=%h%x1f%s%x1f%cI']),
  ]);
  if (!branch.ok) return { ...base, ok: false, error: branch.stderr || '不是 Git 仓库' };

  let ahead = null;
  let behind = null;
  if (upstream.ok && upstream.stdout) {
    const counts = await git(repo.dirAbs, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
    if (counts.ok) [behind, ahead] = counts.stdout.split(/\s+/).map(Number);
  }
  const [commit = '', subject = '', time = ''] = last.ok ? last.stdout.split('\x1f') : [];
  return {
    ...base,
    ok: true,
    branch: branch.stdout || '(detached HEAD)',
    upstream: upstream.ok ? upstream.stdout : '',
    ahead,
    behind,
    dirtyCount: dirty.ok && dirty.stdout ? dirty.stdout.split('\n').length : 0,
    commit,
    subject,
    commitTime: time,
  };
}

export async function listBranches(repo) {
  const [current, locals, remotes] = await Promise.all([
    git(repo.dirAbs, ['branch', '--show-current']),
    git(repo.dirAbs, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(upstream:short)', 'refs/heads']),
    git(repo.dirAbs, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes/origin']),
  ]);
  if (!locals.ok) throw new Error(locals.stderr || '读取本地分支失败');
  const local = locals.stdout
    ? locals.stdout.split('\n').map((l) => {
        const [name, up] = l.split('\t');
        return { name, upstream: up || '' };
      })
    : [];
  const localNames = new Set(local.map((b) => b.name));
  const remote = (remotes.ok && remotes.stdout ? remotes.stdout.split('\n') : [])
    .filter((r) => r && r !== 'origin/HEAD' && r !== 'origin')
    .map((r) => r.replace(/^origin\//, ''))
    .filter((name) => !localNames.has(name));
  return { current: current.ok ? current.stdout : '', local, remoteOnly: remote };
}

async function withRepoLock(repo, isRunBusy, fn) {
  if (isRunBusy?.(repo.dirAbs)) throw new Error(`${repo.name} 正在执行发布任务，请等发布结束后再操作分支`);
  if (locks.has(repo.dirAbs)) throw new Error(`${repo.name} 已有分支操作正在进行`);
  locks.add(repo.dirAbs);
  try {
    return await fn();
  } finally {
    locks.delete(repo.dirAbs);
  }
}

function step(steps, label, res) {
  steps.push({ label, ok: res.ok, output: [res.stdout, res.stderr].filter(Boolean).join('\n') });
  return res;
}

async function ensureClean(repo, steps) {
  const st = step(steps, '检查工作区', await git(repo.dirAbs, ['status', '--porcelain', '--untracked-files=no']));
  if (!st.ok) throw new Error(st.stderr || '无法读取工作区状态');
  if (st.stdout) {
    const n = st.stdout.split('\n').length;
    throw new Error(`工作区有 ${n} 个未提交的改动，请先提交或撤销后再操作（不会强制覆盖）`);
  }
}

async function lockfileChanged(repo, fromRev) {
  if (!fromRev) return [];
  const diff = await git(repo.dirAbs, ['diff', '--name-only', fromRev, 'HEAD', '--', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
  return diff.ok && diff.stdout ? diff.stdout.split('\n') : [];
}

async function fastForward(repo, steps) {
  const up = await git(repo.dirAbs, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!up.ok || !up.stdout) {
    steps.push({ label: '更新', ok: true, output: '当前分支没有关联远程分支，跳过更新' });
    return;
  }
  const res = step(steps, `更新（git merge --ff-only ${up.stdout}）`, await git(repo.dirAbs, ['merge', '--ff-only', up.stdout], GIT_TIMEOUT_MS));
  if (!res.ok) throw new Error('无法快进合并：本地分支有远程没有的提交，或与远程分支已分叉。请在终端手动处理');
}

function failure(err, steps) {
  const e = new Error(err.message);
  e.steps = steps;
  return e;
}

// Release-time code preparation (no lock: the caller is an active release run, which already
// blocks branch-management operations on this repository). Writes git output through `log`.
// Returns { switched, fromRev, toRev, lockfilesChanged }. Throws on any failure.
export async function prepareForRelease(dirAbs, branchName, { update = true, log = () => {} } = {}) {
  const name = String(branchName || '').trim();
  const run = async (args, timeout = GIT_TIMEOUT_MS) => {
    log(`$ git ${args.join(' ')}\n`);
    const r = await git(dirAbs, args, timeout);
    const out = [r.stdout, r.stderr].filter(Boolean).join('\n');
    if (out) log(`${out}\n`);
    return r;
  };
  const repoName = path.basename(dirAbs);
  if (!name || name.startsWith('-') || !(await git(dirAbs, ['check-ref-format', '--branch', name])).ok) {
    throw new Error(`分支名无效：${name || '(空)'}`);
  }
  const current = (await git(dirAbs, ['branch', '--show-current'])).stdout;
  const fromRev = (await git(dirAbs, ['rev-parse', 'HEAD'])).stdout;
  const needSwitch = current !== name;
  if (!needSwitch && !update) {
    log(`[${repoName}] 当前已在 ${name}，未勾选更新，直接使用现有代码\n`);
    return { switched: false, fromRev, toRev: fromRev, lockfilesChanged: [] };
  }

  const dirty = await git(dirAbs, ['status', '--porcelain', '--untracked-files=no']);
  if (!dirty.ok) throw new Error(`[${repoName}] 无法读取工作区状态：${dirty.stderr}`);
  if (dirty.stdout) {
    log(`${dirty.stdout}\n`);
    throw new Error(`[${repoName}] 工作区有 ${dirty.stdout.split('\n').length} 个未提交的改动，不能切换或更新分支`);
  }

  const f = await run(['fetch', '--prune', 'origin']);
  if (!f.ok) throw new Error(`[${repoName}] 抓取远程失败${f.timedOut ? '（超时）' : ''}`);

  if (needSwitch) {
    const hasLocal = (await git(dirAbs, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).ok;
    const hasRemote = (await git(dirAbs, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${name}`])).ok;
    let sw;
    if (hasLocal) sw = await run(['checkout', name, '--']);
    else if (hasRemote) sw = await run(['checkout', '-b', name, '--track', `origin/${name}`]);
    else throw new Error(`[${repoName}] 本地和远程都没有分支 ${name}`);
    if (!sw.ok) throw new Error(`[${repoName}] 切换到 ${name} 失败`);
  }

  if (update) {
    const up = await git(dirAbs, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (!up.ok || !up.stdout) {
      log(`[${repoName}] ${name} 没有关联远程分支，跳过更新\n`);
    } else {
      const m = await run(['merge', '--ff-only', up.stdout]);
      if (!m.ok) throw new Error(`[${repoName}] 无法快进到 ${up.stdout}：本地有远程没有的提交，或已与远程分叉`);
    }
  }

  const toRev = (await git(dirAbs, ['rev-parse', 'HEAD'])).stdout;
  return { switched: needSwitch, fromRev, toRev, lockfilesChanged: await lockfileChanged({ dirAbs }, fromRev) };
}

// What a release of `branch` would add on top of `fromCommit` (the commit released last time).
// Compares against origin/<branch> when it exists, so it is as fresh as the last fetch.
// Returns null when the old commit is unknown to this repository.
export async function commitsSince(dirAbs, fromCommit, branch) {
  if (!fromCommit || !/^[0-9a-f]{4,40}$/i.test(fromCommit) || !branch) return null;
  const remote = `refs/remotes/origin/${branch}`;
  const local = `refs/heads/${branch}`;
  const ref = (await git(dirAbs, ['show-ref', '--verify', '--quiet', remote])).ok ? remote
    : (await git(dirAbs, ['show-ref', '--verify', '--quiet', local])).ok ? local : '';
  if (!ref) return null;
  const range = `${fromCommit}..${ref}`;
  const count = await git(dirAbs, ['rev-list', '--count', range]);
  if (!count.ok) return null;
  const log = await git(dirAbs, ['log', '--format=%h %s', '-n', '8', range]);
  return {
    count: Number(count.stdout) || 0,
    subjects: log.ok && log.stdout ? log.stdout.split('\n') : [],
  };
}

export async function fetchRepo(repo, { isRunBusy } = {}) {
  const steps = [];
  return withRepoLock(repo, isRunBusy, async () => {
    const res = step(steps, '抓取远程（git fetch --prune origin）', await git(repo.dirAbs, ['fetch', '--prune', 'origin'], GIT_TIMEOUT_MS));
    if (!res.ok) throw failure(new Error(res.timedOut ? '抓取超时' : `抓取失败：${res.stderr.split('\n').pop()}`), steps);
    return { steps, status: await repoStatus(repo) };
  });
}

export async function updateRepo(repo, { isRunBusy } = {}) {
  const steps = [];
  return withRepoLock(repo, isRunBusy, async () => {
    try {
      await ensureClean(repo, steps);
      const before = (await git(repo.dirAbs, ['rev-parse', 'HEAD'])).stdout;
      const f = step(steps, '抓取远程（git fetch --prune origin）', await git(repo.dirAbs, ['fetch', '--prune', 'origin'], GIT_TIMEOUT_MS));
      if (!f.ok) throw new Error(`抓取失败：${f.stderr.split('\n').pop()}`);
      await fastForward(repo, steps);
      return { steps, lockfilesChanged: await lockfileChanged(repo, before), status: await repoStatus(repo) };
    } catch (err) {
      throw failure(err, steps);
    }
  });
}

export async function checkoutBranch(repo, branchName, { pull = true, isRunBusy } = {}) {
  const steps = [];
  const name = String(branchName || '').trim();
  return withRepoLock(repo, isRunBusy, async () => {
    try {
      if (!name || name.startsWith('-')) throw new Error('分支名无效');
      const valid = await git(repo.dirAbs, ['check-ref-format', '--branch', name]);
      if (!valid.ok) throw new Error(`分支名无效：${name}`);
      await ensureClean(repo, steps);
      const before = (await git(repo.dirAbs, ['rev-parse', 'HEAD'])).stdout;

      const f = step(steps, '抓取远程（git fetch --prune origin）', await git(repo.dirAbs, ['fetch', '--prune', 'origin'], GIT_TIMEOUT_MS));
      if (!f.ok) throw new Error(`抓取失败：${f.stderr.split('\n').pop()}`);

      const hasLocal = (await git(repo.dirAbs, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).ok;
      const hasRemote = (await git(repo.dirAbs, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${name}`])).ok;
      let sw;
      if (hasLocal) {
        sw = step(steps, `切换到本地分支 ${name}`, await git(repo.dirAbs, ['checkout', name, '--'], GIT_TIMEOUT_MS));
      } else if (hasRemote) {
        sw = step(steps, `从 origin/${name} 新建跟踪分支并切换`, await git(repo.dirAbs, ['checkout', '-b', name, '--track', `origin/${name}`], GIT_TIMEOUT_MS));
      } else {
        throw new Error(`本地和远程都没有分支 ${name}`);
      }
      if (!sw.ok) throw new Error(`切换失败：${sw.stderr.split('\n').pop()}`);

      if (pull && hasLocal) await fastForward(repo, steps);
      return { steps, lockfilesChanged: await lockfileChanged(repo, before), status: await repoStatus(repo) };
    } catch (err) {
      throw failure(err, steps);
    }
  });
}
