import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runCmd(bin, args, timeoutMs = 4000) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim(),
      code: err.code,
    };
  }
}

export async function inspectGitRepo(dirAbs) {
  try {
    const stat = await fs.stat(dirAbs);
    if (!stat.isDirectory()) {
      return { exists: false, error: '目录不存在' };
    }
  } catch {
    return { exists: false, error: '目录不存在' };
  }

  const [branchRes, logRes, statusRes] = await Promise.all([
    runCmd('git', ['-C', dirAbs, 'branch', '--show-current']),
    runCmd('git', ['-C', dirAbs, 'log', '-1', '--format=%h%x1f%s%x1f%cI']),
    runCmd('git', ['-C', dirAbs, 'status', '--porcelain']),
  ]);

  if (!branchRes.ok) {
    return { exists: true, isGit: false, error: branchRes.stderr || '非 Git 仓库' };
  }

  let commit = '';
  let commitSubject = '';
  let commitTime = '';
  if (logRes.ok && logRes.stdout) {
    const parts = logRes.stdout.split('\x1f');
    commit = parts[0] || '';
    commitSubject = parts[1] || '';
    commitTime = parts[2] || '';
  }

  const dirtyLines = statusRes.ok && statusRes.stdout
    ? statusRes.stdout.split('\n').filter(Boolean)
    : [];

  return {
    exists: true,
    isGit: true,
    branch: branchRes.stdout || 'detached HEAD',
    commit,
    commitSubject,
    commitTime,
    dirtyCount: dirtyLines.length,
  };
}

export async function listGitBranches(dirAbs) {
  try {
    const stat = await fs.stat(dirAbs);
    if (!stat.isDirectory()) return { ok: false, branches: [], current: '', error: '目录不存在' };
  } catch {
    return { ok: false, branches: [], current: '', error: '目录不存在' };
  }

  const [currRes, listRes] = await Promise.all([
    runCmd('git', ['-C', dirAbs, 'branch', '--show-current']),
    runCmd('git', ['-C', dirAbs, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes']),
  ]);

  if (!listRes.ok) {
    return { ok: false, branches: [], current: '', error: listRes.stderr || '非 Git 仓库' };
  }

  const current = currRes.ok ? currRes.stdout : '';
  const seen = new Set();
  const branches = [];
  for (const raw of (listRes.stdout || '').split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.endsWith('/HEAD') || !trimmed.includes('/')) continue;
    const name = trimmed.slice(trimmed.indexOf('/') + 1);
    if (!name || name === 'HEAD' || seen.has(name)) continue;
    seen.add(name);
    branches.push(name);
  }
  if (current && !seen.has(current)) {
    branches.unshift(current);
  }
  return { ok: true, branches, current };
}

export function evaluateBranchStatus(git, { expectedBranch, expectedBranchPattern, strictBranch }) {
  if (!git || !git.exists || !git.isGit) {
    return { status: 'error', message: git?.error || '仓库不可用' };
  }
  if (expectedBranch) {
    if (git.branch === expectedBranch) {
      return { status: 'ok', message: `匹配 ${expectedBranch}` };
    }
    return {
      status: strictBranch ? 'blocked' : 'warn',
      message: `当前 ${git.branch}，要求 ${expectedBranch}`,
    };
  }
  if (expectedBranchPattern) {
    if (git.branch.includes(expectedBranchPattern)) {
      return { status: 'ok', message: `匹配 *${expectedBranchPattern}*` };
    }
    return {
      status: 'warn',
      message: `当前 ${git.branch}，通常应包含 ${expectedBranchPattern}`,
    };
  }
  return { status: 'ok', message: git.branch };
}

export async function inspectArtifact(artifact) {
  if (!artifact || !artifact.pathAbs) {
    return { exists: false };
  }
  try {
    const stat = await fs.stat(artifact.pathAbs);
    if (stat.isDirectory()) {
      let hasIndex = false;
      try {
        const idxStat = await fs.stat(path.join(artifact.pathAbs, 'index.html'));
        hasIndex = idxStat.isFile() && idxStat.size > 0;
      } catch {
        hasIndex = false;
      }
      return {
        exists: true,
        isDirectory: true,
        hasIndex,
        sizeBytes: null,
        mtime: stat.mtime.toISOString(),
        path: artifact.path,
        type: artifact.type,
      };
    }
    return {
      exists: true,
      isDirectory: false,
      sizeBytes: stat.size,
      mtime: stat.mtime.toISOString(),
      path: artifact.path,
      type: artifact.type,
    };
  } catch {
    return {
      exists: false,
      isDirectory: false,
      sizeBytes: null,
      mtime: null,
      path: artifact.path,
      type: artifact.type,
    };
  }
}

export async function inspectTarget(target) {
  const [git, scriptExists, artifact, extraRepos] = await Promise.all([
    inspectGitRepo(target.projectDirAbs),
    fs.access(target.scriptPathAbs).then(() => true).catch(() => false),
    inspectArtifact(target.artifact),
    Promise.all(
      (target.extraRepos || []).map(async (repo) => {
        const repoGit = await inspectGitRepo(repo.dirAbs);
        const branchCheck = evaluateBranchStatus(repoGit, {
          expectedBranch: repo.expectedBranch,
          strictBranch: true,
        });
        return {
          name: repo.name,
          dir: repo.dir,
          expectedBranch: repo.expectedBranch,
          git: repoGit,
          branchCheck,
        };
      })
    ),
  ]);

  const branchCheck = evaluateBranchStatus(git, target);

  return {
    id: target.id,
    app: target.app,
    name: target.name,
    category: target.category,
    env: target.env,
    envLabel: target.envLabel,
    platform: target.platform,
    projectDir: target.projectDir,
    scriptPath: target.scriptPath,
    docPath: target.docPath || null,
    expectedBranch: target.expectedBranch || null,
    expectedBranchPattern: target.expectedBranchPattern || null,
    strictBranch: Boolean(target.strictBranch),
    hosts: target.hosts,
    hostArgMode: target.hostArgMode,
    options: target.options,
    notes: target.notes || '',
    scriptExists,
    git,
    branchCheck,
    artifact,
    extraRepos,
  };
}

export async function checkTargetSsh(target, hostIds) {
  const hostsToCheck = Array.isArray(hostIds) && hostIds.length > 0
    ? target.hosts.filter((h) => hostIds.includes(h.id))
    : target.hosts;

  return Promise.all(
    hostsToCheck.map(async (host) => {
      const start = Date.now();
      const res = await runCmd(
        'ssh',
        ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host.sshTarget, 'echo', 'ok'],
        7000
      );
      const latencyMs = Date.now() - start;
      return {
        hostId: host.id,
        label: host.label,
        sshTarget: host.sshTarget,
        remoteDir: host.remoteDir,
        ok: res.ok && res.stdout.includes('ok'),
        latencyMs,
        output: res.stdout,
        error: res.ok ? '' : res.stderr || 'SSH 连接失败',
      };
    })
  );
}
