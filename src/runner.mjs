import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, LOGS_DIR, ROOT_DIR, buildRuntimeEnv, buildScriptInvocation, loadConfig } from './config.mjs';
import { inspectGitRepo } from './inspector.mjs';
import { openRunStore } from './store.mjs';
import { isRepoLocked, prepareForRelease } from './git-manager.mjs';

const IS_WIN = process.platform === 'win32';
const RUNS_FILE = path.join(DATA_DIR, 'runs.json'); // legacy store, migrated into SQLite once
const DB_FILE = path.join(DATA_DIR, 'publisher.db');
const RETENTION_DAYS = Math.max(1, Number(process.env.PUBLISHER_RETENTION_DAYS) || 30);
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function resolveScriptLauncher(scriptPath, args) {
  const ext = path.extname(scriptPath).toLowerCase();
  if (ext === '.ps1') {
    const ps = IS_WIN ? 'powershell.exe' : 'pwsh';
    return {
      bin: ps,
      spawnArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
    };
  }
  if (IS_WIN && (ext === '.bat' || ext === '.cmd')) {
    return {
      bin: process.env.ComSpec || 'cmd.exe',
      spawnArgs: ['/d', '/c', scriptPath, ...args],
    };
  }
  if (IS_WIN) {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    // A non-login Git Bash omits some tool dirs (e.g. usr/bin/core_perl holds shasum).
    const gitRoot = 'C:\\Program Files\\Git';
    const extraPath = ['usr\\bin\\core_perl', 'usr\\bin', 'mingw64\\bin']
      .map((p) => path.join(gitRoot, p))
      .filter((p) => fs.existsSync(p));
    return {
      bin: fs.existsSync(gitBash) ? gitBash : 'bash',
      spawnArgs: [scriptPath, ...args],
      extraPath,
    };
  }
  return {
    bin: 'bash',
    spawnArgs: [scriptPath, ...args],
  };
}

// Child output is UTF-8 from most tools, but on a Chinese Windows machine javac, PowerShell and
// other native tools write in the system code page (GBK). Decode line by line: a line that is not
// valid UTF-8 and looks like legacy-encoded text is decoded with the fallback encoding instead.
// Working on whole lines also keeps multi-byte characters from being cut at chunk boundaries.
const FALLBACK_ENCODING = process.env.PUBLISHER_LOG_FALLBACK_ENCODING || (IS_WIN ? 'gb18030' : '');

function decodeLine(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    const lenient = new TextDecoder('utf-8').decode(buf);
    if (!FALLBACK_ENCODING) return lenient;
    let bad = 0;
    let good = 0;
    for (const ch of lenient) {
      if (ch === '\uFFFD') bad += 1;
      else if (ch.codePointAt(0) > 0x7f) good += 1;
    }
    // Mostly valid UTF-8 with a few damaged bytes: the damage happened upstream, keep it as UTF-8.
    if (good >= bad) return lenient;
    try {
      return new TextDecoder(FALLBACK_ENCODING).decode(buf);
    } catch {
      return lenient;
    }
  }
}

// Returns { write(buf), flush() }; `emit` receives decoded text.
export function createOutputDecoder(emit) {
  let pending = Buffer.alloc(0);
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (pending.length) {
      const out = decodeLine(pending);
      pending = Buffer.alloc(0);
      emit(out);
    }
  };
  return {
    write(buf) {
      clearTimeout(timer);
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;
      const cut = Math.max(pending.lastIndexOf(0x0a), pending.lastIndexOf(0x0d)) + 1;
      if (cut > 0) {
        const lines = pending.subarray(0, cut);
        pending = pending.subarray(cut);
        let text = '';
        let start = 0;
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i] === 0x0a) {
            text += decodeLine(lines.subarray(start, i + 1));
            start = i + 1;
          }
        }
        if (start < lines.length) text += decodeLine(lines.subarray(start));
        emit(text);
      }
      // A prompt or progress text without a line ending still shows up after a short pause.
      if (pending.length) timer = setTimeout(flush, 300);
    },
    flush,
  };
}

function ensureDirs() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

class ReleaseRunner {
  constructor() {
    ensureDirs();
    this.store = openRunStore(DB_FILE);
    this.active = new Map(); // runId -> { run, child, emitter, targetId, projectDirAbs, cancelling }
    this._migrateLegacyJson();
    this._markStaleRuns();
    this.pruneExpired();
    setInterval(() => this.pruneExpired(), PRUNE_INTERVAL_MS).unref();
  }

  // One-time import of the old data/runs.json; the file is kept as runs.json.migrated.
  _migrateLegacyJson() {
    if (!fs.existsSync(RUNS_FILE)) return;
    let legacy = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(RUNS_FILE, 'utf8'));
      legacy = Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      console.error(`[store] runs.json 无法解析，跳过迁移：${err.message}`);
      return;
    }
    const inserted = this.store.importRuns(legacy);
    fs.renameSync(RUNS_FILE, `${RUNS_FILE}.migrated`);
    console.log(`[store] 已从 runs.json 迁移 ${inserted}/${legacy.length} 条发布记录到 ${path.basename(DB_FILE)}`);
  }

  _markStaleRuns() {
    for (const run of this.store.listRunning()) {
      run.status = 'interrupted';
      run.finishedAt = new Date().toISOString();
      run.error = '服务重启导致执行记录中断';
      this.store.saveRun(run);
    }
  }

  // Remove runs (and their log files) older than RETENTION_DAYS, plus orphaned old log files.
  pruneExpired() {
    try {
      const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const ids = this.store.deleteRunsBefore(new Date(cutoffMs).toISOString());
      for (const id of ids) fs.rmSync(this._logFilePath(id), { force: true });
      let orphans = 0;
      for (const name of fs.readdirSync(LOGS_DIR)) {
        if (!name.endsWith('.log') || this.active.has(name.slice(0, -4))) continue;
        const file = path.join(LOGS_DIR, name);
        if (fs.statSync(file).mtimeMs < cutoffMs && !this.store.getRun(name.slice(0, -4))) {
          fs.rmSync(file, { force: true });
          orphans += 1;
        }
      }
      if (ids.length || orphans) {
        console.log(`[store] 清理 ${RETENTION_DAYS} 天前的发布记录 ${ids.length} 条、孤立日志 ${orphans} 个`);
      }
      return { runs: ids.length, orphanLogs: orphans };
    } catch (err) {
      console.error(`[store] 清理过期发布记录失败：${err.message}`);
      return { runs: 0, orphanLogs: 0 };
    }
  }

  _logFilePath(runId) {
    return path.join(LOGS_DIR, `${runId}.log`);
  }

  listRuns({ targetId, status, env, limit = 50 } = {}) {
    return this.store.listRuns({ targetId, status, env, limit });
  }

  getActiveRuns() {
    return [...this.active.values()].map((entry) => entry.run);
  }

  // True when a running release uses this repository (as projectDir).
  isDirBusy(dirAbs) {
    const key = path.resolve(dirAbs);
    for (const entry of this.active.values()) {
      if (entry.projectDirAbs && path.resolve(entry.projectDirAbs) === key) return true;
      if ((entry.extraDirs || []).includes(key)) return true;
    }
    return false;
  }

  // The active run of ANOTHER target that shares this repository (releases of one repo never overlap).
  getActiveRunForDir(dirAbs, exceptTargetId) {
    const key = path.resolve(dirAbs);
    for (const entry of this.active.values()) {
      if (entry.targetId !== exceptTargetId && path.resolve(entry.projectDirAbs) === key) return entry.run;
    }
    return null;
  }

  getLastSuccess(targetId) {
    return this.store.listRuns({ targetId, status: 'success', limit: 1 })[0] || null;
  }

  // Which release built the artifact that is on disk now: the build run (of any target sharing the
  // artifact path) whose time window contains the artifact's mtime. null = built outside the platform
  // or no artifact, in which case its branch cannot be verified.
  findArtifactOrigin(target) {
    const artifactPath = target.artifact?.pathAbs;
    if (!artifactPath) return null;
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(artifactPath).mtimeMs;
    } catch {
      return null;
    }
    const sharing = new Set(
      loadConfig().targets.filter((t) => t.artifact?.pathAbs === artifactPath).map((t) => t.id)
    );
    const run = this.store.listRuns({ limit: 1000 }).find((r) =>
      sharing.has(r.targetId)
      && r.finishedAt
      && !(r.options || []).some((o) => o.id === 'skipBuild')
      && mtimeMs >= Date.parse(r.startedAt) - 1000
      && mtimeMs <= Date.parse(r.finishedAt) + 1000);
    if (!run || !run.gitSnapshot?.branch) return null;
    return {
      runId: run.id,
      targetName: run.targetName,
      branch: run.gitSnapshot.branch,
      commit: run.gitSnapshot.commit || '',
      builtAt: new Date(mtimeMs).toISOString(),
    };
  }

  getActiveRunForTarget(targetId) {
    for (const entry of this.active.values()) {
      if (entry.targetId === targetId) return entry.run;
    }
    return null;
  }

  getRun(runId) {
    const run = this.active.get(runId)?.run || this.store.getRun(runId);
    if (!run) return null;
    let log = '';
    try {
      log = fs.readFileSync(this._logFilePath(runId), 'utf8');
    } catch {
      log = '';
    }
    return { ...run, log, isLive: this.active.has(runId) };
  }

  subscribe(runId, onEvent) {
    const entry = this.active.get(runId);
    if (!entry) return null;
    entry.emitter.on('event', onEvent);
    return () => entry.emitter.off('event', onEvent);
  }

  // Release = prepare code (fetch / switch to the release branch / fast-forward) -> `npm ci` when a
  // lockfile changed -> run the deploy script. All three stages log into the same run log.
  async startRun(target, { hosts = [], options = {}, branch, update = true } = {}) {
    if (!fs.existsSync(target.scriptPathAbs)) {
      throw new Error(`发布脚本不存在：${target.scriptPath}`);
    }

    // A branch switch/update in progress would change the code under the build.
    for (const dir of [target.projectDirAbs, ...(target.extraRepos || []).map((r) => r.dirAbs)]) {
      if (dir && isRepoLocked(dir)) {
        throw new Error(`仓库 ${path.basename(dir)} 正在进行分支操作，请稍后再发布`);
      }
    }

    if (this.getActiveRunForTarget(target.id)) {
      throw new Error(`${target.name} 正在发布中，请等待当前任务完成或取消后再试`);
    }

    // The release may switch branches, so never share a repository with another active run.
    for (const entry of this.active.values()) {
      if (path.resolve(entry.projectDirAbs) === path.resolve(target.projectDirAbs)) {
        throw new Error(`同仓库 ${target.app} 已有发布任务正在运行，请等待完成`);
      }
    }

    const invocation = buildScriptInvocation(target, { hosts, options });
    const enabledIds = new Set(invocation.enabledOptions.map((o) => o.id));
    const isSkipBuild = enabledIds.has('skipBuild');
    const gitBefore = await inspectGitRepo(target.projectDirAbs);
    if (!gitBefore.isGit) throw new Error(`${target.projectDir} 不是可用的 Git 仓库`);

    const strict = target.strictBranch && target.expectedBranch ? target.expectedBranch : '';
    const requested = String(branch || '').trim();
    if (strict && requested && requested !== strict) {
      throw new Error(`${target.name} 只能发布分支 ${strict}`);
    }
    const releaseBranch = strict || requested || gitBefore.branch;
    let doUpdate = Boolean(update);
    if (isSkipBuild) {
      // Skipping the build reuses the existing artifact, which was built from the current checkout.
      if (releaseBranch !== gitBefore.branch) {
        throw new Error(`勾选「跳过构建」时不能切换分支：当前 ${gitBefore.branch}，发布要求 ${releaseBranch}。请取消「跳过构建」`);
      }
      // ...and it must not be an artifact that another environment's branch left behind.
      const origin = this.findArtifactOrigin(target);
      if (origin && origin.branch !== releaseBranch) {
        throw new Error(`现有产物是用 ${origin.branch} 分支构建的（${origin.targetName}），不能直接发布到要求 ${releaseBranch} 的目标。请取消「跳过构建」`);
      }
      doUpdate = false;
    }
    const extraRepos = (target.extraRepos || []).filter((r) => !r.onlyWithOption || enabledIds.has(r.onlyWithOption));

    const runId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const run = {
      id: runId,
      targetId: target.id,
      targetName: target.name,
      app: target.app,
      category: target.category,
      env: target.env,
      envLabel: target.envLabel,
      platform: target.platform,
      hosts: invocation.resolvedHosts.map((h) => h.id),
      options: invocation.enabledOptions,
      command: invocation.displayCommand,
      releaseBranch,
      updateBeforeRelease: doUpdate,
      gitSnapshot: {
        branch: gitBefore.branch || '',
        commit: gitBefore.commit || '',
        commitSubject: gitBefore.commitSubject || '',
        dirtyCount: gitBefore.dirtyCount || 0,
      },
      startedAt,
      finishedAt: null,
      durationMs: null,
      status: 'running',
      exitCode: null,
    };

    ensureDirs();
    const logPath = this._logFilePath(runId);
    const header = [
      `# 发布任务 ${runId}`,
      `# 目标: ${target.name} (${invocation.resolvedHosts.map((h) => h.label).join(', ')})`,
      `# 仓库: ${target.projectDir}（当前 ${gitBefore.branch || 'unknown'} @ ${gitBefore.commit || '-'}）`,
      `# 发布分支: ${releaseBranch}${strict ? '（严格分支）' : ''}，发布前更新: ${doUpdate ? '是' : '否'}${isSkipBuild ? '（跳过构建）' : ''}`,
      `# 命令: ${invocation.displayCommand}`,
      `# 开始: ${startedAt}`,
      '------------------------------------------------------------\n',
    ].join('\n');
    fs.writeFileSync(logPath, header, 'utf8');

    const logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });
    const emitter = new EventEmitter();
    const entry = {
      run,
      child: null, // the process of the current stage (npm ci / deploy script)
      emitter,
      targetId: target.id,
      projectDirAbs: target.projectDirAbs,
      extraDirs: (target.extraRepos || []).map((r) => path.resolve(r.dirAbs)),
      cancelling: false,
      startMs: Date.now(),
    };
    this.active.set(runId, entry);
    this.store.saveRun(run);

    const pushChunk = (text) => {
      logStream.write(text);
      emitter.emit('event', { type: 'log', chunk: text });
    };

    const finalize = ({ exitCode = null, signal = null, error = null } = {}) => {
      if (!this.active.has(runId)) return;
      this.active.delete(runId);
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - entry.startMs;
      run.exitCode = exitCode;
      const secs = (run.durationMs / 1000).toFixed(1);

      if (entry.cancelling) {
        run.status = 'cancelled';
        pushChunk(`\n[已停止] 任务已被手动终止${signal ? ` (signal: ${signal})` : ''}\n`);
      } else if (error) {
        run.status = 'failed';
        run.error = error.message;
        pushChunk(`\n[失败] ${error.message}，耗时 ${secs}s\n`);
      } else if (exitCode === 0) {
        run.status = 'success';
        pushChunk(`\n[完成] 退出码 0，耗时 ${secs}s\n`);
      } else {
        run.status = 'failed';
        pushChunk(`\n[失败] 退出码 ${exitCode ?? 'null'}${signal ? ` (signal: ${signal})` : ''}，耗时 ${secs}s\n`);
      }

      logStream.end();
      try {
        this.store.saveRun(run);
      } catch (err) {
        console.error(`[store] 保存发布记录 ${runId} 失败：${err.message}`);
      }
      emitter.emit('event', { type: 'done', run });
      emitter.removeAllListeners();
    };

    const runEnv = buildRuntimeEnv(process.env);
    const checkCancelled = () => {
      if (entry.cancelling) throw new Error('已手动停止');
    };

    const pipeline = async () => {
      pushChunk('== [1/3] 准备代码 ==\n');
      const prep = await prepareForRelease(target.projectDirAbs, releaseBranch, { update: doUpdate, log: pushChunk });
      checkCancelled();
      for (const extra of extraRepos) {
        const extraBranch = extra.expectedBranch || releaseBranch;
        pushChunk(`-- 关联仓库 ${extra.name}（${extraBranch}）\n`);
        await prepareForRelease(extra.dirAbs, extraBranch, { update: doUpdate, log: pushChunk });
        checkCancelled();
      }
      const gitAfter = await inspectGitRepo(target.projectDirAbs);
      run.gitSnapshot = {
        branch: gitAfter.branch || '',
        commit: gitAfter.commit || '',
        commitSubject: gitAfter.commitSubject || '',
        dirtyCount: gitAfter.dirtyCount || 0,
      };
      this.store.saveRun(run);
      pushChunk(`代码就绪：${run.gitSnapshot.branch} @ ${run.gitSnapshot.commit} ${run.gitSnapshot.commitSubject}\n`);

      pushChunk('\n== [2/3] 依赖检查 ==\n');
      const hasPackageJson = fs.existsSync(path.join(target.projectDirAbs, 'package.json'));
      const needInstall = hasPackageJson && (prep.lockfilesChanged.length > 0
        || !fs.existsSync(path.join(target.projectDirAbs, 'node_modules')));
      if (needInstall && !isSkipBuild) {
        pushChunk(prep.lockfilesChanged.length
          ? `依赖锁文件有变化（${prep.lockfilesChanged.join('、')}），执行 npm ci\n`
          : '缺少 node_modules，执行 npm ci\n');
        const npm = IS_WIN
          ? { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm ci --no-audit --no-fund'] }
          : { bin: 'npm', args: ['ci', '--no-audit', '--no-fund'] };
        const res = await this._spawnStage(entry, pushChunk, npm.bin, npm.args, target.projectDirAbs, runEnv);
        checkCancelled();
        if (res.code !== 0) throw new Error(`npm ci 失败（退出码 ${res.code ?? 'null'}）`);
      } else {
        pushChunk(!hasPackageJson ? '非 Node 项目，跳过\n'
          : isSkipBuild ? '已勾选「跳过构建」，不检查依赖\n' : '依赖无变化，跳过 npm ci\n');
      }

      pushChunk('\n== [3/3] 执行发布脚本 ==\n');
      const launcher = resolveScriptLauncher(invocation.scriptPath, invocation.args);
      const scriptEnv = { ...runEnv };
      if (launcher.extraPath?.length) {
        const pathKey = Object.keys(scriptEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
        scriptEnv[pathKey] = [scriptEnv[pathKey], ...launcher.extraPath].filter(Boolean).join(path.delimiter);
      }
      // Bash scripts get an `scp` wrapper that reports upload progress (see src/shims).
      if (path.basename(launcher.bin).toLowerCase().startsWith('bash') && !scriptEnv.BASH_ENV) {
        scriptEnv.BASH_ENV = path.join(ROOT_DIR, 'src', 'shims', 'env.sh');
      }
      const res = await this._spawnStage(entry, pushChunk, launcher.bin, launcher.spawnArgs, invocation.cwd, scriptEnv);
      finalize({ exitCode: res.code, signal: res.signal });
    };

    pipeline().catch((error) => finalize({ error }));
    return { ...run, log: header, isLive: true };
  }

  // Run one child process of a release stage, streaming its output into the run log.
  _spawnStage(entry, pushChunk, bin, args, cwd, env) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd,
        env: { ...env, TERM: 'dumb', FORCE_COLOR: '0' },
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      entry.child = child;
      const out = createOutputDecoder(pushChunk);
      const err = createOutputDecoder(pushChunk);
      child.stdout.on('data', (buf) => out.write(buf));
      child.stderr.on('data', (buf) => err.write(buf));
      child.on('error', (err) => {
        entry.child = null;
        reject(new Error(`无法启动 ${path.basename(bin)}：${err.message}`));
      });
      child.on('close', (code, signal) => {
        out.flush();
        err.flush();
        entry.child = null;
        resolve({ code, signal });
      });
    });
  }

  cancelRun(runId) {
    const entry = this.active.get(runId);
    if (!entry) {
      throw new Error('该任务未在运行中');
    }
    entry.cancelling = true;
    // During the git stage there is no child process; the pipeline stops after the current git command.
    const pid = entry.child?.pid;
    if (pid) {
      if (IS_WIN) {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {});
      } else {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          try {
            entry.child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
        setTimeout(() => {
          if (this.active.has(runId) && entry.child?.pid === pid) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 5000);
      }
    }
    return { ok: true };
  }
}

export const runner = new ReleaseRunner();
