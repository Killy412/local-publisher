import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'targets.json');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const LOGS_DIR = path.join(DATA_DIR, 'logs');

export function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

export function collapseHome(absPath) {
  if (!absPath || typeof absPath !== 'string') return '';
  const home = os.homedir();
  if (absPath === home) return '~';
  if (absPath.startsWith(home + path.sep)) return '~' + absPath.slice(home.length);
  return absPath;
}

let cachedMtime = 0;
let cachedConfig = null;

// config/targets.json is local (git-ignored); the first start copies the bundled example.
function ensureConfigFile() {
  if (fs.existsSync(CONFIG_PATH)) return;
  const example = path.join(ROOT_DIR, 'config', 'targets.example.json');
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  if (fs.existsSync(example)) fs.copyFileSync(example, CONFIG_PATH);
  else fs.writeFileSync(CONFIG_PATH, '{\n  "environments": [],\n  "targets": []\n}\n', 'utf8');
}

function readRawConfig() {
  ensureConfigFile();
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return {
    ...raw,
    workspaceName: raw.workspaceName || '本地发布工作区',
    environments: Array.isArray(raw.environments) ? raw.environments : [],
    targets: Array.isArray(raw.targets) ? raw.targets : [],
  };
}

// Optional top-level "runtime": { "env": { KEY: value }, "pathPrepend": [dir, ...] }
// merged into the environment of every release script run.
export function buildRuntimeEnv(baseEnv = process.env) {
  const { runtime } = loadConfig();
  const env = { ...baseEnv };
  for (const [k, v] of Object.entries(runtime?.env || {})) {
    if (typeof v === 'string' && k) env[k] = expandHome(v);
  }
  const prepend = (runtime?.pathPrepend || []).filter((p) => typeof p === 'string' && p.trim()).map(expandHome);
  if (prepend.length) {
    // Windows env keys are case-insensitive; reuse whichever PATH key exists.
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    env[pathKey] = [...prepend, env[pathKey] || ''].filter(Boolean).join(path.delimiter);
  }
  return env;
}

function saveRawConfig(raw) {
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
  cachedConfig = null;
  cachedMtime = 0;
}

export function loadConfig() {
  ensureConfigFile();
  const stat = fs.statSync(CONFIG_PATH);
  if (cachedConfig && stat.mtimeMs === cachedMtime) {
    return cachedConfig;
  }
  const raw = readRawConfig();
  const envMap = new Map(raw.environments.map((e) => [e.id, e]));
  const targets = raw.targets.map((t) => {
    const envObj = envMap.get(t.env);
    return {
      ...t,
      envLabel: t.envLabel || envObj?.label || t.env,
      platform: t.platform || envObj?.platform || 'Linux',
      projectDirAbs: expandHome(t.projectDir),
      scriptPathAbs: expandHome(t.scriptPath),
      docPathAbs: t.docPath ? expandHome(t.docPath) : null,
      artifact: t.artifact && t.artifact.path
        ? {
            ...t.artifact,
            pathAbs: expandHome(t.artifact.path),
          }
        : null,
      extraRepos: (t.extraRepos || []).map((r) => ({
        ...r,
        dirAbs: expandHome(r.dir),
      })),
      hosts: t.hosts || [],
      options: t.options || [],
    };
  });

  cachedConfig = {
    workspaceName: raw.workspaceName,
    environments: raw.environments,
    runtime: raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : {},
    // Optional extra source folders whose repositories are listed in branch management.
    repoRoots: (Array.isArray(raw.repoRoots) ? raw.repoRoots : []).filter((r) => typeof r === 'string').map(expandHome),
    targets,
  };
  cachedMtime = stat.mtimeMs;
  return cachedConfig;
}

export function getTargetById(targetId) {
  const { targets } = loadConfig();
  return targets.find((t) => t.id === targetId) || null;
}

function validateSlug(id, label) {
  const clean = String(id || '').trim();
  if (!clean) throw new Error(`${label}不能为空`);
  if (!/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error(`${label}仅支持字母、数字、下划线、连字符和点`);
  }
  return clean;
}

export function upsertEnvironment(input, existingId = null) {
  const raw = readRawConfig();
  const id = existingId ? validateSlug(existingId, '环境 ID') : validateSlug(input.id, '环境 ID');
  const label = String(input.label || '').trim();
  if (!label) throw new Error('环境名称不能为空');
  const platform = String(input.platform || 'Linux').trim();
  const description = String(input.description || '').trim();

  const envObj = { id, label, platform, description };
  const idx = raw.environments.findIndex((e) => e.id === id);

  if (existingId) {
    if (idx === -1) throw new Error(`未找到环境：${id}`);
    raw.environments[idx] = envObj;
    // Sync envLabel/platform for targets in this env if they matched old label
    for (const t of raw.targets) {
      if (t.env === id) {
        t.envLabel = label;
        t.platform = platform;
      }
    }
  } else {
    if (idx !== -1) throw new Error(`环境 ID 已存在：${id}`);
    raw.environments.push(envObj);
  }

  saveRawConfig(raw);
  return envObj;
}

export function deleteEnvironment(envId) {
  const raw = readRawConfig();
  const inUse = raw.targets.filter((t) => t.env === envId);
  if (inUse.length > 0) {
    throw new Error(`该环境下仍有 ${inUse.length} 个发布目标，请先移除或迁移后再删除`);
  }
  const next = raw.environments.filter((e) => e.id !== envId);
  if (next.length === raw.environments.length) {
    throw new Error(`未找到环境：${envId}`);
  }
  raw.environments = next;
  saveRawConfig(raw);
  return { ok: true };
}

function normalizeTargetInput(input, raw, existingId) {
  const app = String(input.app || '').trim();
  const env = String(input.env || '').trim();
  const category = String(input.category || '后端').trim();
  const projectDir = String(input.projectDir || '').trim();
  const scriptPath = String(input.scriptPath || '').trim();

  if (!app) throw new Error('应用名不能为空');
  if (!env) throw new Error('请选择所属环境');
  if (!projectDir) throw new Error('项目仓库路径不能为空');
  if (!scriptPath) throw new Error('发布脚本路径不能为空');

  const envObj = raw.environments.find((e) => e.id === env);
  const envLabel = String(input.envLabel || envObj?.label || env).trim();
  // ID and display name are optional: they default to "<app>-<env>" and "<app> (<env label>)".
  const id = existingId
    ? validateSlug(existingId, '目标 ID')
    : validateSlug(String(input.id || '').trim() || `${app}-${env}`.replace(/[^a-zA-Z0-9._-]+/g, '-'), '目标 ID');
  const name = String(input.name || '').trim() || `${app} (${envLabel})`;
  // Fields the edit form does not send keep their stored value instead of being wiped.
  const existing = existingId ? raw.targets.find((t) => t.id === id) : null;
  const keep = (key) => (input[key] === undefined ? existing?.[key] : input[key]);
  const platform = String(input.platform || envObj?.platform || 'Linux').trim();

  const hostArgMode = ['none', 'single-or-all', 'positional-list'].includes(input.hostArgMode)
    ? input.hostArgMode
    : 'none';

  const hosts = (Array.isArray(input.hosts) ? input.hosts : [])
    .map((h) => {
      const hostId = String(h.id || '').trim();
      const old = (existing?.hosts || []).find((x) => x.id === hostId);
      return {
        id: hostId,
        label: String(h.label || old?.label || hostId).trim(),
        sshTarget: String(h.sshTarget || hostId).trim(),
        remoteDir: String(h.remoteDir || '').trim(),
        defaultSelected: (h.defaultSelected ?? old?.defaultSelected) !== false,
      };
    })
    .filter((h) => h.id);

  if (hosts.length === 0) {
    throw new Error('请至少配置一个目标服务器');
  }

  const options = (Array.isArray(input.options) ? input.options : [])
    .map((o) => {
      const optId = String(o.id || '').trim();
      const old = (existing?.options || []).find((x) => x.id === optId);
      return {
        id: optId,
        flag: String(o.flag || '').trim(),
        label: String(o.label || o.flag || '').trim(),
        description: String(o.description ?? old?.description ?? '').trim(),
        default: Boolean(o.default),
      };
    })
    .filter((o) => o.id && o.flag);

  const extraReposInput = keep('extraRepos');
  const extraRepos = (Array.isArray(extraReposInput) ? extraReposInput : [])
    .map((r) => ({
      name: String(r.name || '').trim(),
      dir: String(r.dir || '').trim(),
      expectedBranch: String(r.expectedBranch || '').trim() || undefined,
      // Only prepare/check this repo when the named release option is enabled (e.g. releaseCommon).
      onlyWithOption: String(r.onlyWithOption || '').trim() || undefined,
    }))
    .filter((r) => r.name && r.dir);

  const targetObj = {
    id,
    app,
    name,
    category,
    env,
    envLabel,
    platform,
    projectDir,
    scriptPath,
    strictBranch: Boolean(input.strictBranch),
    hosts,
    hostArgMode,
    options,
    notes: String(input.notes || '').trim(),
  };

  const docPath = String(keep('docPath') || '').trim();
  if (docPath) targetObj.docPath = docPath;
  if (input.expectedBranch && String(input.expectedBranch).trim()) {
    targetObj.expectedBranch = String(input.expectedBranch).trim();
  }
  const branchPattern = String(keep('expectedBranchPattern') || '').trim();
  if (branchPattern) targetObj.expectedBranchPattern = branchPattern;
  if (extraRepos.length > 0) {
    targetObj.extraRepos = extraRepos;
  }
  if (input.artifact && String(input.artifact.path || '').trim()) {
    targetObj.artifact = {
      type: String(input.artifact.type || 'JAR').trim(),
      path: String(input.artifact.path).trim(),
    };
  }

  return targetObj;
}

export function upsertTarget(input, existingId = null) {
  const raw = readRawConfig();
  const targetObj = normalizeTargetInput(input, raw, existingId);
  const idx = raw.targets.findIndex((t) => t.id === targetObj.id);

  if (existingId) {
    if (idx === -1) throw new Error(`未找到发布目标：${existingId}`);
    raw.targets[idx] = targetObj;
  } else {
    if (idx !== -1) throw new Error(`目标 ID 已存在：${targetObj.id}`);
    raw.targets.push(targetObj);
  }

  saveRawConfig(raw);
  return getTargetById(targetObj.id);
}

export function deleteTarget(targetId) {
  const raw = readRawConfig();
  const next = raw.targets.filter((t) => t.id !== targetId);
  if (next.length === raw.targets.length) {
    throw new Error(`未找到发布目标：${targetId}`);
  }
  raw.targets = next;
  saveRawConfig(raw);
  return { ok: true };
}

export function buildScriptInvocation(target, { hosts = [], options = {} } = {}) {
  const allowedHosts = new Map(target.hosts.map((h) => [h.id, h]));
  let resolvedHosts = [];

  if (target.hostArgMode === 'none') {
    resolvedHosts = [...target.hosts];
  } else {
    const requested = Array.isArray(hosts) && hosts.length > 0
      ? hosts
      : target.hosts.filter((h) => h.defaultSelected !== false).map((h) => h.id);
    for (const hId of requested) {
      if (!allowedHosts.has(hId)) {
        throw new Error(`不支持的目标服务器: ${hId}`);
      }
      if (!resolvedHosts.some((h) => h.id === hId)) {
        resolvedHosts.push(allowedHosts.get(hId));
      }
    }
    if (resolvedHosts.length === 0) {
      throw new Error('请至少选择一个目标服务器');
    }
  }

  const args = [];
  const enabledOptions = [];
  for (const opt of target.options) {
    const enabled = options[opt.id] !== undefined ? Boolean(options[opt.id]) : Boolean(opt.default);
    if (enabled) {
      args.push(opt.flag);
      enabledOptions.push({ id: opt.id, flag: opt.flag, label: opt.label });
    }
  }

  if (target.hostArgMode === 'single-or-all') {
    if (resolvedHosts.length === target.hosts.length) {
      args.push('all');
    } else if (resolvedHosts.length === 1) {
      args.push(resolvedHosts[0].id);
    } else {
      throw new Error('当前脚本仅支持选择单个服务器或全部服务器');
    }
  } else if (target.hostArgMode === 'positional-list') {
    for (const h of resolvedHosts) {
      args.push(h.id);
    }
  }

  const scriptRel = path.relative(target.projectDirAbs, target.scriptPathAbs);
  const displayScript = scriptRel.startsWith('..')
    ? target.scriptPath
    : `./${scriptRel.split(path.sep).join('/')}`;
  const displayCommand = [displayScript, ...args].join(' ');

  return {
    scriptPath: target.scriptPathAbs,
    cwd: target.projectDirAbs,
    args,
    displayCommand,
    resolvedHosts,
    enabledOptions,
  };
}
