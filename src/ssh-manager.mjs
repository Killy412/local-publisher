import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { collapseHome, expandHome } from './config.mjs';

const execFileAsync = promisify(execFile);

const SSH_DIR = path.join(os.homedir(), '.ssh');
const SSH_CONFIG_PATH = path.join(SSH_DIR, 'config');

async function ensureSshDir() {
  await fsp.mkdir(SSH_DIR, { recursive: true, mode: 0o700 });
}

function validateAlias(alias) {
  const clean = String(alias || '').trim();
  if (!clean) throw new Error('Host 别名不能为空');
  if (!/^[a-zA-Z0-9._-]+$/.test(clean) || clean === '*') {
    throw new Error('Host 别名仅支持字母、数字、点、下划线和连字符');
  }
  return clean;
}

function validateSafeHost(val, label) {
  const clean = String(val || '').trim();
  if (!clean) throw new Error(`${label}不能为空`);
  if (/[\s\r\n"'`$;&|<>]/.test(clean)) {
    throw new Error(`${label}包含非法字符`);
  }
  return clean;
}

function validatePort(port) {
  if (port === undefined || port === null || String(port).trim() === '') return 22;
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('端口必须是 1-65535 的整数');
  }
  return num;
}

export async function listLocalKeys() {
  await ensureSshDir();
  const entries = await fsp.readdir(SSH_DIR);
  const pubFiles = entries.filter((f) => f.endsWith('.pub')).sort();
  const keys = [];

  for (const file of pubFiles) {
    const pubPath = path.join(SSH_DIR, file);
    try {
      const content = (await fsp.readFile(pubPath, 'utf8')).trim();
      if (!content) continue;
      const parts = content.split(/\s+/);
      const privateKeyPath = pubPath.slice(0, -4);
      const hasPrivateKey = fs.existsSync(privateKeyPath);
      let fingerprint = '';
      try {
        const { stdout } = await execFileAsync('ssh-keygen', ['-lf', pubPath], { timeout: 3000 });
        fingerprint = stdout.trim();
      } catch {
        fingerprint = '';
      }
      keys.push({
        name: file.slice(0, -4),
        fileName: file,
        pubPath: collapseHome(pubPath),
        privateKeyPath: collapseHome(privateKeyPath),
        hasPrivateKey,
        type: parts[0] || '',
        comment: parts.slice(2).join(' '),
        content,
        fingerprint,
      });
    } catch {
      // skip unreadable
    }
  }
  return keys;
}

export async function generateLocalKey({ name = 'id_ed25519', comment = '' } = {}) {
  await ensureSshDir();
  const safeName = validateAlias(name);
  const privPath = path.join(SSH_DIR, safeName);
  const pubPath = `${privPath}.pub`;

  if (fs.existsSync(privPath) || fs.existsSync(pubPath)) {
    throw new Error(`密钥已存在：${collapseHome(privPath)}`);
  }

  const keyComment = String(comment || '').trim() || `${os.userInfo().username}@${os.hostname()}`;
  await execFileAsync(
    'ssh-keygen',
    ['-t', 'ed25519', '-N', '', '-C', keyComment, '-f', privPath],
    { timeout: 10000 }
  );

  const keys = await listLocalKeys();
  return keys.find((k) => k.name === safeName) || null;
}

function parseSshConfigText(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const preamble = [];
  const blocks = [];
  let current = null;

  for (const line of lines) {
    const m = line.match(/^\s*Host\s+(.+?)\s*$/i);
    if (m) {
      if (current) blocks.push(current);
      current = {
        headerPattern: m[1].trim(),
        lines: [line],
      };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) blocks.push(current);

  return { preamble, blocks };
}

function extractBlockFields(block) {
  const fields = {
    alias: block.headerPattern,
    hostName: '',
    user: '',
    port: 22,
    identityFile: '',
    proxyJump: '',
    serverAliveInterval: '',
    identitiesOnly: false,
    isWildcard: /[\s*?]/.test(block.headerPattern),
  };

  for (const line of block.lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([A-Za-z0-9]+)(?:\s+|\s*=\s*)(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'hostname') fields.hostName = val;
    else if (key === 'user') fields.user = val;
    else if (key === 'port') fields.port = Number(val) || 22;
    else if (key === 'identityfile') fields.identityFile = val;
    else if (key === 'proxyjump') fields.proxyJump = val;
    else if (key === 'serveraliveinterval') fields.serverAliveInterval = val;
    else if (key === 'identitiesonly') fields.identitiesOnly = val.toLowerCase() === 'yes';
  }
  return fields;
}

function formatHostBlock(host) {
  const lines = [`Host ${host.alias}`];
  lines.push(`  HostName ${host.hostName}`);
  if (host.user) lines.push(`  User ${host.user}`);
  if (host.port && Number(host.port) !== 22) lines.push(`  Port ${host.port}`);
  if (host.identityFile) {
    lines.push(`  IdentityFile ${host.identityFile}`);
    lines.push('  IdentitiesOnly yes');
  }
  if (host.proxyJump) lines.push(`  ProxyJump ${host.proxyJump}`);
  if (host.serverAliveInterval) {
    lines.push(`  ServerAliveInterval ${host.serverAliveInterval}`);
  } else {
    lines.push('  ServerAliveInterval 60');
  }
  return lines;
}

function serializeConfig(preamble, blocks) {
  const parts = [];
  const preText = preamble.join('\n').trimEnd();
  if (preText) parts.push(preText);
  for (const b of blocks) {
    const bText = b.lines.join('\n').trimEnd();
    if (bText) parts.push(bText);
  }
  return parts.join('\n\n') + '\n';
}

async function writeSshConfigAtomic(content) {
  await ensureSshDir();
  const tmp = `${SSH_CONFIG_PATH}.duzhou.tmp`;
  await fsp.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  await fsp.chmod(tmp, 0o600).catch(() => {});
  await fsp.rename(tmp, SSH_CONFIG_PATH);
}

export async function listSshHosts() {
  await ensureSshDir();
  let text = '';
  try {
    text = await fsp.readFile(SSH_CONFIG_PATH, 'utf8');
  } catch {
    return [];
  }
  const { blocks } = parseSshConfigText(text);
  return blocks
    .map(extractBlockFields)
    .filter((h) => !h.isWildcard);
}

export async function upsertSshHost(input, existingAlias = null) {
  await ensureSshDir();
  const alias = existingAlias ? validateAlias(existingAlias) : validateAlias(input.alias);
  const hostName = validateSafeHost(input.hostName, '服务器地址 (HostName)');
  const user = input.user ? validateSafeHost(input.user, '用户名 (User)') : '';
  const port = validatePort(input.port);
  const identityFile = input.identityFile ? validateSafeHost(input.identityFile, '密钥路径 (IdentityFile)') : '';
  const proxyJump = input.proxyJump ? validateSafeHost(input.proxyJump, '跳板机 (ProxyJump)') : '';
  const serverAliveInterval = input.serverAliveInterval ? String(Number(input.serverAliveInterval) || 60) : '60';

  let text = '';
  try {
    text = await fsp.readFile(SSH_CONFIG_PATH, 'utf8');
  } catch {
    text = '';
  }

  const { preamble, blocks } = parseSshConfigText(text);
  const newBlockLines = formatHostBlock({
    alias,
    hostName,
    user,
    port,
    identityFile,
    proxyJump,
    serverAliveInterval,
  });

  const idx = blocks.findIndex((b) => b.headerPattern === alias);
  if (existingAlias) {
    if (idx === -1) throw new Error(`未找到 SSH 配置：${alias}`);
    blocks[idx] = { headerPattern: alias, lines: newBlockLines };
  } else {
    if (idx !== -1) throw new Error(`SSH Host 别名已存在：${alias}`);
    blocks.push({ headerPattern: alias, lines: newBlockLines });
  }

  await writeSshConfigAtomic(serializeConfig(preamble, blocks));
  const hosts = await listSshHosts();
  return hosts.find((h) => h.alias === alias);
}

export async function deleteSshHost(alias) {
  const safeAlias = validateAlias(alias);
  let text = '';
  try {
    text = await fsp.readFile(SSH_CONFIG_PATH, 'utf8');
  } catch {
    throw new Error('~/.ssh/config 不存在');
  }

  const { preamble, blocks } = parseSshConfigText(text);
  const next = blocks.filter((b) => b.headerPattern !== safeAlias);
  if (next.length === blocks.length) {
    throw new Error(`未找到 SSH 配置：${safeAlias}`);
  }
  await writeSshConfigAtomic(serializeConfig(preamble, next));
  return { ok: true };
}

export async function testSshAlias(alias) {
  const safeAlias = validateAlias(alias);
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(
      'ssh',
      ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', safeAlias, 'echo', 'ok'],
      { timeout: 7000 }
    );
    const ok = stdout.includes('ok');
    return {
      alias: safeAlias,
      ok,
      latencyMs: Date.now() - start,
      output: stdout.trim(),
      error: ok ? '' : '未收到预期响应',
    };
  } catch (err) {
    return {
      alias: safeAlias,
      ok: false,
      latencyMs: Date.now() - start,
      output: (err.stdout || '').toString().trim(),
      error: (err.stderr || err.message || '连接失败').toString().trim(),
    };
  }
}

async function resolvePublicKey(pubKeyPath) {
  const keys = await listLocalKeys();
  if (!keys.length) {
    throw new Error('本机 ~/.ssh/ 下未找到公钥，请先点击「生成 SSH 密钥」');
  }
  if (!pubKeyPath) {
    return keys.find((k) => k.name === 'id_ed25519') || keys[0];
  }
  const abs = path.resolve(expandHome(pubKeyPath));
  if (!abs.startsWith(SSH_DIR + path.sep) || !abs.endsWith('.pub')) {
    throw new Error('仅允许使用 ~/.ssh/ 目录下的 .pub 公钥文件');
  }
  const match = keys.find((k) => path.resolve(expandHome(k.pubPath)) === abs);
  if (!match) throw new Error(`未找到公钥文件：${pubKeyPath}`);
  return match;
}

function buildRemoteInstallCommand(pubKeyContent, platform, isAdmin) {
  const b64Key = Buffer.from(pubKeyContent + '\n', 'utf8').toString('base64');
  if (platform === 'Windows') {
    const psScript = isAdmin
      ? [
          "$ErrorActionPreference = 'Stop'",
          `$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Key}')).Trim()`,
          "$authFile = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
          "if (-not (Test-Path -LiteralPath $authFile)) { New-Item -ItemType File -Path $authFile -Force | Out-Null }",
          "$existing = Get-Content -LiteralPath $authFile -ErrorAction SilentlyContinue",
          "if ($existing -notcontains $key) { Add-Content -LiteralPath $authFile -Value $key -Encoding UTF8 }",
          "icacls.exe $authFile /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null",
          "Write-Output 'DUZHOU_KEY_OK'",
        ].join('; ')
      : [
          "$ErrorActionPreference = 'Stop'",
          `$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Key}')).Trim()`,
          "$sshDir = Join-Path $env:USERPROFILE '.ssh'",
          "New-Item -ItemType Directory -Path $sshDir -Force | Out-Null",
          "$authFile = Join-Path $sshDir 'authorized_keys'",
          "if (-not (Test-Path -LiteralPath $authFile)) { New-Item -ItemType File -Path $authFile -Force | Out-Null }",
          "$existing = Get-Content -LiteralPath $authFile -ErrorAction SilentlyContinue",
          "if ($existing -notcontains $key) { Add-Content -LiteralPath $authFile -Value $key -Encoding UTF8 }",
          "Write-Output 'DUZHOU_KEY_OK'",
        ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }

  // Linux: use base64 decode so quotes/special chars in key comment never break shell
  return `sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && KEY=$(printf %s "${b64Key}" | base64 -d 2>/dev/null || printf %s "${b64Key}" | base64 -D) && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && grep -qxF "$KEY" ~/.ssh/authorized_keys || printf "%s\\n" "$KEY" >> ~/.ssh/authorized_keys && echo DUZHOU_KEY_OK'`;
}

export async function installPublicKey({
  alias,
  hostName,
  user,
  port = 22,
  platform = 'Linux',
  isAdmin = false,
  password,
  pubKeyPath,
  saveConfig = true,
}) {
  const key = await resolvePublicKey(pubKeyPath);
  const safeAlias = alias ? validateAlias(alias) : '';

  let targetHost = hostName ? validateSafeHost(hostName, '服务器地址') : '';
  let targetUser = user ? validateSafeHost(user, '用户名') : '';
  let targetPort = validatePort(port);

  if (safeAlias && !targetHost) {
    const hosts = await listSshHosts();
    const found = hosts.find((h) => h.alias === safeAlias);
    if (!found) throw new Error(`未找到 SSH 别名：${safeAlias}`);
    targetHost = found.hostName;
    targetUser = targetUser || found.user;
    targetPort = found.port || 22;
  }

  if (!targetHost) throw new Error('请填写服务器地址 (HostName)');

  const remoteCmd = buildRemoteInstallCommand(key.content, platform, Boolean(isAdmin));
  const sshDest = targetUser ? `${targetUser}@${targetHost}` : targetHost;

  if (process.platform === 'win32') {
    throw new Error('Windows 服务器暂不支持通过密码自动推送公钥（缺少 expect），请展开下方「查看手动终端命令」在终端执行，或先手动追加公钥后再在此处测试免密。');
  }

  if (!password) {
    throw new Error('请输入本次登录密码（密码仅用于本次写入公钥，不会被保存）');
  }

  // Use expect with password passed via env var (never in argv)
  const expectScript = `
set timeout 20
log_user 1
set pw $env(DUZHOU_SSH_PW)
set dest $env(DUZHOU_SSH_DEST)
set port $env(DUZHOU_SSH_PORT)
set rcmd $env(DUZHOU_SSH_CMD)
spawn ssh -T -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o PubkeyAuthentication=no -p $port $dest $rcmd
expect {
  -re "(?i)password:" {
    send -- "$pw\\r"
    exp_continue
  }
  -re "(?i)yes/no" {
    send -- "yes\\r"
    exp_continue
  }
  eof
}
catch wait result
exit [lindex $result 3]
`;

  let installOutput = '';
  try {
    const { stdout, stderr } = await execFileAsync('expect', ['-c', expectScript], {
      timeout: 25000,
      env: {
        ...process.env,
        DUZHOU_SSH_PW: String(password),
        DUZHOU_SSH_DEST: sshDest,
        DUZHOU_SSH_PORT: String(targetPort),
        DUZHOU_SSH_CMD: remoteCmd,
      },
    });
    installOutput = `${stdout}\n${stderr}`.trim();
  } catch (err) {
    const detail = `${err.stdout || ''}\n${err.stderr || err.message || ''}`.trim();
    throw new Error(`写入公钥失败：${detail.slice(-400)}`);
  }

  if (!installOutput.includes('DUZHOU_KEY_OK')) {
    throw new Error(`远程未返回成功标记，请检查用户名、密码或服务器权限。输出：${installOutput.slice(-300)}`);
  }

  // Optionally save/update ~/.ssh/config alias
  let savedHost = null;
  if (saveConfig && safeAlias) {
    const existing = (await listSshHosts()).find((h) => h.alias === safeAlias);
    savedHost = await upsertSshHost(
      {
        alias: safeAlias,
        hostName: targetHost,
        user: targetUser,
        port: targetPort,
        identityFile: key.privateKeyPath,
      },
      existing ? safeAlias : null
    );
  }

  // Verify passwordless login right away
  let verify = null;
  if (safeAlias) {
    verify = await testSshAlias(safeAlias);
  } else {
    const start = Date.now();
    try {
      const { stdout } = await execFileAsync(
        'ssh',
        [
          '-T',
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-i', expandHome(key.privateKeyPath),
          '-p', String(targetPort),
          sshDest,
          'echo', 'ok',
        ],
        { timeout: 7000 }
      );
      verify = { ok: stdout.includes('ok'), latencyMs: Date.now() - start, error: '' };
    } catch (err) {
      verify = { ok: false, latencyMs: Date.now() - start, error: (err.stderr || err.message || '').trim() };
    }
  }

  return {
    ok: true,
    savedHost,
    verify,
    pubKeyUsed: key.pubPath,
  };
}
