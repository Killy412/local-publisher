import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import {
  CONFIG_PATH,
  ROOT_DIR,
  buildScriptInvocation,
  collapseHome,
  deleteEnvironment,
  deleteTarget,
  expandHome,
  getTargetById,
  loadConfig,
  upsertEnvironment,
  upsertTarget,
} from './config.mjs';
import { checkTargetSsh, inspectTarget, listGitBranches } from './inspector.mjs';
import {
  checkoutBranch,
  collectRepos,
  sourceRoots,
  fetchRepo,
  commitsSince,
  listBranches,
  repoStatus,
  updateRepo,
} from './git-manager.mjs';
import { runner } from './runner.mjs';
import {
  deleteSshHost,
  generateLocalKey,
  installPublicKey,
  listLocalKeys,
  listSshHosts,
  testSshAlias,
  upsertSshHost,
} from './ssh-manager.mjs';

const execFileAsync = promisify(execFile);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('请求体过大');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

const IS_WIN = process.platform === 'win32';

async function checkScriptSyntax(scriptPath, content) {
  const ext = path.extname(scriptPath || '').toLowerCase();
  if (ext === '.bat' || ext === '.cmd') {
    return { ok: true, message: '批处理脚本已跳过语法检查' };
  }
  if (ext === '.ps1') {
    if (!IS_WIN) {
      return { ok: true, message: 'PowerShell 脚本在非 Windows 环境下已跳过语法检查' };
    }
    const tmpPs = path.join(os.tmpdir(), `duzhou-syntax-${Date.now()}-${Math.random().toString(16).slice(2)}.ps1`);
    try {
      await fs.writeFile(tmpPs, content, 'utf8');
      const psCmd = `$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile('${tmpPs.replace(/'/g, "''")}', [ref]$null, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }`;
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: 6000 });
      return { ok: true, message: 'PowerShell 语法检查通过' };
    } catch (err) {
      const stderr = (err.stderr || err.message || 'PowerShell 语法检查失败').toString().trim();
      return { ok: false, message: stderr };
    } finally {
      await fs.unlink(tmpPs).catch(() => {});
    }
  }

  const bashBin = IS_WIN && fsSync.existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : 'bash';
  const tmpFile = path.join(os.tmpdir(), `duzhou-syntax-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`);
  try {
    await fs.writeFile(tmpFile, content, 'utf8');
    await execFileAsync(bashBin, ['-n', tmpFile], { timeout: 5000 });
    return { ok: true, message: 'bash -n 语法检查通过' };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { ok: true, message: '本机未找到 bash，已跳过语法检查' };
    }
    const stderr = (err.stderr || err.message || '语法检查失败').toString().replaceAll(tmpFile, 'script.sh').trim();
    return { ok: false, message: stderr };
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

// This service edits scripts and runs releases, so the API only answers its own page:
// other websites open in the browser (cross-origin requests, DNS rebinding) are refused.
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function rejectForeignRequest(req) {
  const host = String(req.headers.host || '');
  const hostName = host.replace(/:\d+$/, '');
  if (LOOPBACK_NAMES.has(HOST) && !LOOPBACK_NAMES.has(hostName)) return '仅允许通过本机地址访问';
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = '';
    }
    if (originHost !== host) return '拒绝来自其他站点的请求';
  }
  return '';
}

// Branch management covers the target repositories and every other repository in their source folders.
function allRepos() {
  const config = loadConfig();
  return collectRepos(config.targets, sourceRoots(config.targets, config.repoRoots));
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/health') {
    const config = loadConfig();
    return sendJson(res, 200, {
      ok: true,
      workspaceName: config.workspaceName,
      configPath: CONFIG_PATH,
      activeCount: runner.getActiveRuns().length,
      now: new Date().toISOString(),
    });
  }

  if (method === 'GET' && pathname === '/api/git/branches') {
    const dir = url.searchParams.get('dir') || '';
    if (!dir.trim()) {
      return sendJson(res, 200, { ok: false, branches: [], current: '', error: '请先填写仓库目录' });
    }
    const result = await listGitBranches(expandHome(dir.trim()));
    return sendJson(res, 200, result);
  }

  // --- Branch management for target repositories ---
  if (method === 'GET' && pathname === '/api/repos') {
    const repos = allRepos();
    const statuses = await Promise.all(repos.map((r) => repoStatus(r)));
    for (const s of statuses) s.releasing = runner.isDirBusy(repos.find((r) => r.id === s.id).dirAbs);
    const config = loadConfig();
    return sendJson(res, 200, {
      repos: statuses,
      roots: sourceRoots(config.targets, config.repoRoots).map(collapseHome),
    });
  }

  const repoActionMatch = pathname.match(/^\/api\/repos\/([^/]+)\/(branches|fetch|update|checkout)$/);
  if (repoActionMatch) {
    const repo = allRepos().find((r) => r.id === decodeURIComponent(repoActionMatch[1]));
    if (!repo) return sendJson(res, 404, { error: '未找到仓库' });
    const action = repoActionMatch[2];
    const isRunBusy = (dir) => runner.isDirBusy(dir);
    if (method === 'GET' && action === 'branches') {
      return sendJson(res, 200, await listBranches(repo));
    }
    if (method === 'POST') {
      const body = action === 'checkout' ? await readJsonBody(req) : {};
      try {
        let result;
        if (action === 'fetch') result = await fetchRepo(repo, { isRunBusy });
        else if (action === 'update') result = await updateRepo(repo, { isRunBusy });
        else if (action === 'checkout') {
          result = await checkoutBranch(repo, body.branch, { pull: body.pull !== false, isRunBusy });
        }
        if (result) return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        return sendJson(res, 409, { error: err.message, steps: err.steps || [] });
      }
    }
  }

  // --- SSH Passwordless Management ---
  if (method === 'GET' && pathname === '/api/ssh/overview') {
    const [keys, hosts] = await Promise.all([listLocalKeys(), listSshHosts()]);
    return sendJson(res, 200, { keys, hosts });
  }

  if (method === 'POST' && pathname === '/api/ssh/keys') {
    const body = await readJsonBody(req);
    const key = await generateLocalKey(body);
    return sendJson(res, 201, { key });
  }

  if (method === 'POST' && pathname === '/api/ssh/hosts') {
    const body = await readJsonBody(req);
    const host = await upsertSshHost(body, null);
    return sendJson(res, 201, { host });
  }

  const sshTestMatch = pathname.match(/^\/api\/ssh\/hosts\/([^/]+)\/test$/);
  if (method === 'POST' && sshTestMatch) {
    const alias = decodeURIComponent(sshTestMatch[1]);
    const result = await testSshAlias(alias);
    return sendJson(res, 200, { result });
  }

  const sshHostMatch = pathname.match(/^\/api\/ssh\/hosts\/([^/]+)$/);
  if (sshHostMatch) {
    const alias = decodeURIComponent(sshHostMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const host = await upsertSshHost(body, alias);
      return sendJson(res, 200, { host });
    }
    if (method === 'DELETE') {
      const result = await deleteSshHost(alias);
      return sendJson(res, 200, result);
    }
  }

  if (method === 'POST' && pathname === '/api/ssh/install-key') {
    const body = await readJsonBody(req);
    const result = await installPublicKey(body);
    return sendJson(res, 200, result);
  }

  // --- Environments CRUD ---
  if (method === 'GET' && pathname === '/api/environments') {
    const config = loadConfig();
    return sendJson(res, 200, { environments: config.environments });
  }

  if (method === 'POST' && pathname === '/api/environments') {
    const body = await readJsonBody(req);
    const environment = upsertEnvironment(body, null);
    return sendJson(res, 201, { environment });
  }

  const envMatch = pathname.match(/^\/api\/environments\/([^/]+)$/);
  if (envMatch) {
    const envId = decodeURIComponent(envMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const environment = upsertEnvironment(body, envId);
      return sendJson(res, 200, { environment });
    }
    if (method === 'DELETE') {
      const result = deleteEnvironment(envId);
      return sendJson(res, 200, result);
    }
  }

  // --- Targets list & CRUD ---
  if (method === 'GET' && pathname === '/api/targets') {
    const config = loadConfig();
    const inspected = await Promise.all(
      config.targets.map(async (t) => {
        const info = await inspectTarget(t);
        const activeRun = runner.getActiveRunForTarget(t.id);
        const targetRuns = runner.listRuns({ targetId: t.id, limit: 1 });
        const repoRun = activeRun ? null : runner.getActiveRunForDir(t.projectDirAbs, t.id);
        return {
          ...info,
          artifact: info.artifact?.exists
            ? { ...info.artifact, builtFrom: runner.findArtifactOrigin(t) }
            : info.artifact,
          activeRunId: activeRun ? activeRun.id : null,
          // Another target of the same repository is being released: this one has to wait.
          repoBusyRun: repoRun ? { id: repoRun.id, targetName: repoRun.targetName } : null,
          lastRun: targetRuns[0] || null,
        };
      })
    );
    return sendJson(res, 200, {
      workspaceName: config.workspaceName,
      environments: config.environments,
      targets: inspected,
    });
  }

  if (method === 'POST' && pathname === '/api/targets') {
    const body = await readJsonBody(req);
    const target = upsertTarget(body, null);
    return sendJson(res, 201, { target });
  }

  const targetMatch = pathname.match(/^\/api\/targets\/([^/]+)$/);
  if (targetMatch) {
    const targetId = decodeURIComponent(targetMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const target = upsertTarget(body, targetId);
      return sendJson(res, 200, { target });
    }
    if (method === 'DELETE') {
      if (runner.getActiveRunForTarget(targetId)) {
        return sendJson(res, 409, { error: '该目标正在发布中，请先停止任务后再删除' });
      }
      const result = deleteTarget(targetId);
      return sendJson(res, 200, result);
    }
  }

  // --- Script read / syntax check / save ---
  const scriptCheckMatch = pathname.match(/^\/api\/targets\/([^/]+)\/script\/check$/);
  if (method === 'POST' && scriptCheckMatch) {
    const target = getTargetById(decodeURIComponent(scriptCheckMatch[1]));
    if (!target) return sendJson(res, 404, { error: '未找到目标配置' });
    const body = await readJsonBody(req);
    const content = String(body.content ?? '').replace(/\r\n/g, '\n');
    const result = await checkScriptSyntax(target.scriptPathAbs, content);
    return sendJson(res, 200, result);
  }

  const scriptMatch = pathname.match(/^\/api\/targets\/([^/]+)\/script$/);
  if (scriptMatch) {
    const target = getTargetById(decodeURIComponent(scriptMatch[1]));
    if (!target) return sendJson(res, 404, { error: '未找到目标配置' });

    if (method === 'GET') {
      let scriptContent = '';
      let scriptExists = false;
      let docContent = '';
      try {
        scriptContent = await fs.readFile(target.scriptPathAbs, 'utf8');
        scriptExists = true;
      } catch {
        scriptContent = '';
      }
      if (target.docPathAbs) {
        try {
          docContent = await fs.readFile(target.docPathAbs, 'utf8');
        } catch {
          docContent = '';
        }
      }
      return sendJson(res, 200, {
        targetId: target.id,
        scriptPath: target.scriptPath,
        scriptExists,
        docPath: target.docPath || null,
        scriptContent,
        docContent,
      });
    }

    if (method === 'PUT') {
      if (runner.getActiveRunForTarget(target.id)) {
        return sendJson(res, 409, { error: '该目标正在发布中，暂不允许覆盖脚本' });
      }
      const body = await readJsonBody(req);
      const rawContent = String(body.content ?? '').replace(/\r\n/g, '\n');
      if (!rawContent.trim()) {
        return sendJson(res, 400, { error: '脚本内容不能为空' });
      }
      const skipSyntaxCheck = Boolean(body.skipSyntaxCheck);
      if (!skipSyntaxCheck) {
        const syntax = await checkScriptSyntax(target.scriptPathAbs, rawContent);
        if (!syntax.ok) {
          return sendJson(res, 400, { error: `语法检查未通过：${syntax.message}`, syntax });
        }
      }
      const dir = path.dirname(target.scriptPathAbs);
      await fs.mkdir(dir, { recursive: true });
      const finalContent = rawContent.endsWith('\n') ? rawContent : `${rawContent}\n`;
      await fs.writeFile(target.scriptPathAbs, finalContent, { encoding: 'utf8', mode: 0o755 });
      if (!IS_WIN) {
        await fs.chmod(target.scriptPathAbs, 0o755).catch(() => {});
      }
      return sendJson(res, 200, {
        ok: true,
        scriptPath: target.scriptPath,
        bytes: Buffer.byteLength(finalContent, 'utf8'),
      });
    }
  }

  // Branch info for the release dialog: current branch, sync state and selectable branches.
  const releaseInfoMatch = pathname.match(/^\/api\/targets\/([^/]+)\/release-info$/);
  if (method === 'GET' && releaseInfoMatch) {
    const target = getTargetById(decodeURIComponent(releaseInfoMatch[1]));
    if (!target) return sendJson(res, 404, { error: '未找到目标配置' });
    const repo = collectRepos([target])[0];
    const [status, branches] = await Promise.all([repoStatus(repo), listBranches(repo).catch(() => null)]);
    const strict = target.strictBranch && target.expectedBranch ? target.expectedBranch : '';
    const all = branches ? [...branches.local.map((b) => b.name), ...branches.remoteOnly] : [];
    // What changed since the last successful release of this target (shown before confirming).
    const last = runner.getLastSuccess(target.id);
    const lastBranch = strict || status.branch || '';
    const since = last?.gitSnapshot?.commit
      ? await commitsSince(repo.dirAbs, last.gitSnapshot.commit, lastBranch)
      : null;
    return sendJson(res, 200, {
      lastRelease: last
        ? {
            commit: last.gitSnapshot?.commit || '',
            branch: last.gitSnapshot?.branch || '',
            startedAt: last.startedAt,
            comparedBranch: lastBranch,
            newCommits: since ? since.count : null,
            subjects: since ? since.subjects : [],
          }
        : null,
      artifactOrigin: runner.findArtifactOrigin(target),
      strictBranch: strict,
      current: status.branch || '',
      upstream: status.upstream || '',
      behind: status.behind,
      ahead: status.ahead,
      dirtyCount: status.dirtyCount || 0,
      branches: strict ? [strict] : all,
      branchExists: strict ? all.includes(strict) : true,
    });
  }

  const previewMatch = pathname.match(/^\/api\/targets\/([^/]+)\/preview$/);
  if (method === 'POST' && previewMatch) {
    const target = getTargetById(decodeURIComponent(previewMatch[1]));
    if (!target) return sendJson(res, 404, { error: '未找到目标配置' });
    const body = await readJsonBody(req);
    const invocation = buildScriptInvocation(target, body);
    return sendJson(res, 200, {
      displayCommand: invocation.displayCommand,
      cwd: target.projectDir,
      hosts: invocation.resolvedHosts,
      options: invocation.enabledOptions,
    });
  }

  const sshMatch = pathname.match(/^\/api\/targets\/([^/]+)\/check-ssh$/);
  if (method === 'POST' && sshMatch) {
    const target = getTargetById(decodeURIComponent(sshMatch[1]));
    if (!target) return sendJson(res, 404, { error: '未找到目标配置' });
    const body = await readJsonBody(req);
    const results = await checkTargetSsh(target, body.hosts);
    return sendJson(res, 200, { targetId: target.id, results });
  }

  if (method === 'GET' && pathname === '/api/runs') {
    const targetId = url.searchParams.get('targetId') || undefined;
    const status = url.searchParams.get('status') || undefined;
    const env = url.searchParams.get('env') || undefined;
    const limit = Number(url.searchParams.get('limit') || 50);
    return sendJson(res, 200, {
      runs: runner.listRuns({ targetId, status, env, limit }),
      activeRuns: runner.getActiveRuns(),
    });
  }

  if (method === 'POST' && pathname === '/api/runs') {
    const body = await readJsonBody(req);
    const target = getTargetById(body.targetId);
    if (!target) return sendJson(res, 404, { error: '未找到发布目标' });
    const run = await runner.startRun(target, {
      hosts: body.hosts,
      options: body.options,
      branch: body.branch,
      update: body.update !== false,
    });
    return sendJson(res, 201, { run });
  }

  const streamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
  if (method === 'GET' && streamMatch) {
    const runId = decodeURIComponent(streamMatch[1]);
    const run = runner.getRun(runId);
    if (!run) return sendJson(res, 404, { error: '未找到发布记录' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    const writeEvent = (eventName, data) => {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('init', {
      run: { ...run, log: undefined },
      log: run.log,
    });

    if (!run.isLive) {
      writeEvent('done', { run: { ...run, log: undefined } });
      return res.end();
    }

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    const unsubscribe = runner.subscribe(runId, (ev) => {
      if (ev.type === 'log') {
        writeEvent('log', { chunk: ev.chunk });
      } else if (ev.type === 'done') {
        writeEvent('done', { run: ev.run });
        clearInterval(heartbeat);
        res.end();
      }
    });

    req.on('close', () => {
      clearInterval(heartbeat);
      if (unsubscribe) unsubscribe();
    });
    return;
  }

  const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const runId = decodeURIComponent(cancelMatch[1]);
    const result = runner.cancelRun(runId);
    return sendJson(res, 200, result);
  }

  const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === 'GET' && runMatch) {
    const runId = decodeURIComponent(runMatch[1]);
    const run = runner.getRun(runId);
    if (!run) return sendJson(res, 404, { error: '未找到发布记录' });
    return sendJson(res, 200, { run });
  }

  return sendJson(res, 404, { error: '接口不存在' });
}

async function serveStatic(req, res, pathname) {
  const relPath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  try {
    const data = await fs.readFile(fullPath);
    const ext = path.extname(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
    if (url.pathname.startsWith('/api/')) {
      const denied = rejectForeignRequest(req);
      if (denied) return sendJson(res, 403, { error: denied });
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendJson(res, 400, { error: err?.message || '服务器处理失败' });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`发布平台已启动: http://${HOST}:${PORT}`);
  console.log(`配置文件: ${CONFIG_PATH}`);
});
