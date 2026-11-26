// Runs the real scp (argv[2]) with the given arguments and prints upload progress to stderr.
// Progress = how much of the local files scp has read so far, sampled from the operating system;
// when that cannot be read, only the elapsed time is reported. scp's exit code is passed through.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';

const [realScp, ...args] = process.argv.slice(2);
const total = Number(process.env.SCP_PROGRESS_TOTAL) || 0;
const names = process.env.SCP_PROGRESS_NAMES || '';
const INTERVAL_MS = Math.max(500, Number(process.env.SCP_PROGRESS_INTERVAL_MS) || 3000);

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const say = (text) => process.stderr.write(`${text}\n`);
const run = (bin, argv) => new Promise((resolve) => {
  execFile(bin, argv, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
});

const child = spawn(realScp, args, { stdio: 'inherit', windowsHide: true });
const startedAt = Date.now();
say(`[上传] ${names}（${mb(total)}）`);

// Bytes of the upload read by scp so far, or null when unknown.
let doneBefore = 0; // sizes of files already finished (when several files are uploaded)
let lastOffset = 0;
async function bytesRead() {
  if (process.platform === 'win32') {
    // Total bytes written by the scp process: the file content it pipes to ssh.
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}").WriteTransferCount`]);
    const n = Number(out.trim());
    return Number.isFinite(n) && out.trim() ? n : null;
  }
  // The read position of the regular file scp has open (offsets restart with each file).
  let offset = null;
  if (process.platform === 'linux') {
    try {
      for (const fd of fs.readdirSync(`/proc/${child.pid}/fd`)) {
        if (Number(fd) < 3 || !fs.statSync(`/proc/${child.pid}/fd/${fd}`).isFile()) continue;
        const pos = /pos:\s*(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/fdinfo/${fd}`, 'utf8'));
        if (pos) offset = Math.max(offset ?? 0, Number(pos[1]));
      }
    } catch {
      return null;
    }
  } else {
    const out = await run('lsof', ['-a', '-p', String(child.pid), '-o', '-F', 'fto']);
    let type = '';
    let fd = '';
    for (const line of out.split('\n')) {
      if (line[0] === 'f') fd = line.slice(1);
      else if (line[0] === 't') type = line.slice(1);
      else if (line[0] === 'o' && type === 'REG' && /^\d+$/.test(fd) && Number(fd) >= 3) {
        const pos = Number(line.slice(1).replace(/^0t/, ''));
        if (Number.isFinite(pos)) offset = Math.max(offset ?? 0, pos);
      }
    }
  }
  if (offset == null) return null;
  if (offset < lastOffset) doneBefore += lastOffset; // moved on to the next file
  lastOffset = offset;
  return doneBefore + offset;
}

let busy = false;
let finished = false;
let lastShown = -1;
const timer = setInterval(async () => {
  if (busy || finished) return;
  busy = true;
  const done = await bytesRead();
  busy = false;
  if (finished) return;
  const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  if (done == null) {
    say(`[上传] 进行中，已用 ${secs}s`);
    return;
  }
  const sent = Math.min(done, total);
  if (sent === lastShown) return;
  lastShown = sent;
  // Read ahead of the network by scp's buffers, so never claim 100% before scp exits.
  const pct = Math.min(99, Math.floor((sent / total) * 100));
  say(`[上传] ${pct}%（${mb(sent)} / ${mb(total)}，${mb(sent / secs)}/s）`);
}, INTERVAL_MS);

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => child.kill(sig));
}

child.on('error', (err) => {
  finished = true;
  clearInterval(timer);
  say(`scp: ${err.message}`);
  process.exit(127);
});

child.on('close', (code, signal) => {
  finished = true;
  clearInterval(timer);
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (code === 0) say(`[上传] 完成 ${mb(total)}，用时 ${secs}s`);
  else say(`[上传] 失败（${signal || `退出码 ${code}`}），用时 ${secs}s`);
  process.exit(code ?? 1);
});
