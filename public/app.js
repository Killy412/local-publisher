const PAGES = {
  overview: '发布',
  history: '发布记录',
  branches: '分支管理',
  ssh: 'SSH 免密',
};

const STATUS_MAP = {
  success: ['good', '成功'],
  failed: ['bad', '失败'],
  cancelled: ['warn', '已停止'],
  interrupted: ['bad', '已中断'],
  running: ['warn', '执行中'],
};

const ENV_STORAGE_KEY = 'duzhou-active-env-v1';

const state = {
  page: 'overview',
  activeEnv: localStorage.getItem(ENV_STORAGE_KEY) || '',
  historyTargetFilter: '',
  historyStatusFilter: '',
  workspaceName: '本地发布工作区',
  environments: [],
  targets: [],
  runs: [],
  activeRuns: [],
  expanded: new Set(), // target ids whose detail panel is open on the overview
  repos: [],
  repoRoots: [],
  showOtherRepos: localStorage.getItem('duzhou-other-repos-v1') !== '0',
  reposLoaded: false,
  reposLoading: false,
  repoBusy: {}, // repo id -> label of the git operation in progress
  sshKeys: [],
  sshHosts: [],
  sshTestResults: {},
  loading: false,
  eventSource: null,
  currentLogRunId: null,
};

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function formatShortTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatDuration(ms) {
  if (ms == null) return '-';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

// Duration of a run; a running one shows the time elapsed so far and keeps counting.
function durationCell(run) {
  if (run.status === 'running' && run.startedAt) {
    return `<span data-live-since="${esc(run.startedAt)}">${esc(formatDuration(Date.now() - Date.parse(run.startedAt)))}</span>`;
  }
  return esc(formatDuration(run.durationMs));
}

setInterval(() => {
  document.querySelectorAll('[data-live-since]').forEach((el) => {
    el.textContent = formatDuration(Date.now() - Date.parse(el.dataset.liveSince));
  });
}, 1000);

function formatSize(bytes) {
  if (bytes == null) return '目录';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusBadge(status) {
  const [cls, label] = STATUS_MAP[status] || ['', status || '-'];
  return `<span class="tag ${cls}">${esc(label)}</span>`;
}

// Only real obstacles are flagged. Being on another branch is not one: releasing switches branches itself.
function branchBadge(target) {
  if (!target.scriptExists) return '<span class="tag bad">缺少脚本</span>';
  if (!target.git?.exists) return '<span class="tag bad">目录缺失</span>';
  if (target.git.isGit === false) return '<span class="tag bad">非 Git 仓库</span>';
  if (target.repoBusyRun) {
    return `<span class="tag warn" title="同仓库的「${esc(target.repoBusyRun.targetName)}」正在发布，结束后才能发布">等待同仓库发布</span>`;
  }
  if (target.git.dirtyCount > 0) {
    return `<span class="tag warn" title="工作区有未提交改动，发布时不能切换或更新分支">未提交 ${target.git.dirtyCount}</span>`;
  }
  const bc = target.branchCheck;
  if (bc?.status === 'warn') return `<span class="tag warn" title="${esc(bc.message)}">分支提醒</span>`;
  const hint = bc?.status === 'blocked' ? `发布时自动切换到 ${target.expectedBranch}` : '';
  return `<span class="tag good" title="${esc(hint)}">就绪</span>`;
}

function getEnvLabel(envId) {
  if (!envId) return '全部环境';
  const found = state.environments.find((e) => e.id === envId);
  return found ? found.label : envId;
}

function setActiveEnv(envId) {
  state.activeEnv = envId || '';
  try {
    localStorage.setItem(ENV_STORAGE_KEY, state.activeEnv);
  } catch {
    // ignore
  }
  state.historyTargetFilter = '';
  render();
}

function showMessage(text, tone = '') {
  const el = $('#message');
  el.className = tone ? `notice ${tone}` : 'notice';
  el.textContent = text;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.data = data;
    throw err;
  }
  return data;
}

async function refreshAll(silent = false) {
  state.loading = true;
  if (!silent) $('#refresh-btn').disabled = true;
  try {
    const [tRes, rRes, sRes] = await Promise.all([
      api('/api/targets'),
      api('/api/runs?limit=100'),
      api('/api/ssh/overview'),
    ]);
    state.workspaceName = tRes.workspaceName || state.workspaceName;
    state.environments = tRes.environments || [];
    state.targets = tRes.targets || [];
    state.runs = rRes.runs || [];
    state.activeRuns = rRes.activeRuns || [];
    state.sshKeys = sRes.keys || [];
    state.sshHosts = sRes.hosts || [];

    // Reset activeEnv if deleted
    if (state.activeEnv && !state.environments.some((e) => e.id === state.activeEnv)) {
      state.activeEnv = '';
    }

    $('#workspace-footer').textContent = state.workspaceName;
    syncEnvSelector();
    render();
  } catch (err) {
    showMessage(`加载数据失败：${err.message}`, 'bad-box');
  } finally {
    state.loading = false;
    $('#refresh-btn').disabled = false;
  }
}

function closeEnvMenu() {
  const menu = $('#env-menu');
  const trigger = $('#env-trigger');
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function toggleEnvMenu() {
  const menu = $('#env-menu');
  const trigger = $('#env-trigger');
  if (!menu || !trigger) return;
  const opening = menu.hidden;
  menu.hidden = !opening;
  trigger.setAttribute('aria-expanded', opening ? 'true' : 'false');
}

function syncEnvSelector() {
  const labelEl = $('#env-trigger-label');
  const menuEl = $('#env-menu');
  if (!labelEl || !menuEl) return;

  const activeLabel = getEnvLabel(state.activeEnv);
  // "Windows · test" -> two lines (name + muted detail) so it fits the narrow sidebar.
  const sepIdx = activeLabel.indexOf(' · ');
  labelEl.innerHTML = sepIdx > 0
    ? `<span class="env-trigger-name">${esc(activeLabel.slice(0, sepIdx))}</span><span class="env-trigger-sub">${esc(activeLabel.slice(sepIdx + 3))}</span>`
    : `<span class="env-trigger-name">${esc(activeLabel)}</span>`;
  // The sidebar is narrow; expose the full name on hover in case it is truncated.
  $('#env-trigger')?.setAttribute('title', `当前环境：${activeLabel}`);

  const items = [
    { id: '', label: '全部环境', count: state.targets.length },
    ...state.environments.map((env) => ({
      id: env.id,
      label: env.label,
      count: state.targets.filter((t) => t.env === env.id).length,
    })),
  ];

  menuEl.innerHTML = items
    .map((item) => {
      const selected = state.activeEnv === item.id;
      return `<button
        type="button"
        role="option"
        aria-selected="${selected ? 'true' : 'false'}"
        class="env-option ${selected ? 'active' : ''}"
        data-env-pick="${esc(item.id)}"
      >
        <span class="env-option-label">${esc(item.label)}</span>
        <span class="env-option-meta">
          <span class="env-count">${item.count}</span>
          <span class="env-check" aria-hidden="true">${selected ? '✓' : ''}</span>
        </span>
      </button>`;
    })
    .join('');
}

function closeStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  state.currentLogRunId = null;
}

let openCustomMenu = null;

function closeCustomSelect() {
  if (!openCustomMenu) return;
  const { menu, trigger } = openCustomMenu;
  menu.remove();
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  openCustomMenu = null;
}

function enhanceSelects(root = document) {
  closeCustomSelect();
  root.querySelectorAll('select:not([data-cselect-ready])').forEach((sel) => {
    sel.dataset.cselectReady = '1';
    sel.classList.add('native-select-hidden');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');

    const wrap = document.createElement('div');
    wrap.className = 'cselect';
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'cselect-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const ariaLabel = sel.getAttribute('aria-label');
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
    if (sel.disabled) trigger.disabled = true;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'cselect-label';
    trigger.appendChild(labelSpan);
    trigger.insertAdjacentHTML(
      'beforeend',
      '<svg class="cselect-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2.5 4.25L6 7.75L9.5 4.25" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    );
    // Put the trigger BEFORE the native select: a wrapping <label> forwards clicks to its first
    // labelable descendant, which must be our trigger, not the hidden native <select>.
    wrap.insertBefore(trigger, sel);
    // Never let the native picker open; hand any direct interaction over to the custom one.
    sel.addEventListener('mousedown', (e) => {
      e.preventDefault();
      trigger.click();
    });
    sel.addEventListener('focus', () => trigger.focus());

    const syncLabel = () => {
      const opt = sel.options[sel.selectedIndex];
      labelSpan.textContent = opt ? opt.textContent : '请选择';
      trigger.disabled = sel.disabled;
    };
    sel._syncCustomSelect = syncLabel;
    syncLabel();
    sel.addEventListener('change', syncLabel);

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openCustomMenu && openCustomMenu.trigger === trigger) {
        closeCustomSelect();
        return;
      }
      closeEnvMenu();
      closeCustomSelect();

      const menu = document.createElement('div');
      menu.className = 'cselect-menu';
      menu.setAttribute('role', 'listbox');

      Array.from(sel.options).forEach((opt) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `cselect-option ${opt.value === sel.value ? 'active' : ''}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', opt.value === sel.value ? 'true' : 'false');
        item.innerHTML = `<span class="cselect-option-text">${esc(opt.textContent)}</span>${
          opt.value === sel.value ? '<span class="cselect-check" aria-hidden="true">✓</span>' : ''
        }`;
        item.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (sel.value !== opt.value) {
            sel.value = opt.value;
            syncLabel();
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          closeCustomSelect();
          trigger.focus();
        });
        menu.appendChild(item);
      });

      // Append inside dialog if trigger is inside open dialog (so top-layer shows it!)
      const hostLayer = trigger.closest('dialog') || document.body;
      hostLayer.appendChild(menu);

      const rect = trigger.getBoundingClientRect();
      const menuHeight = Math.min(260, menu.scrollHeight + 12);
      const spaceBelow = window.innerHeight - rect.bottom - 10;
      const openUp = spaceBelow < menuHeight && rect.top > menuHeight;

      menu.style.minWidth = `${Math.max(rect.width, 160)}px`;
      menu.style.maxWidth = `${Math.min(window.innerWidth - 24, Math.max(rect.width, 320))}px`;
      menu.style.left = `${Math.min(rect.left, window.innerWidth - Math.max(rect.width, 160) - 12)}px`;
      menu.style.top = openUp ? `${Math.max(8, rect.top - menuHeight - 6)}px` : `${rect.bottom + 6}px`;

      trigger.setAttribute('aria-expanded', 'true');
      openCustomMenu = { menu, trigger };
    });
  });
}

function openDialog(heading, html) {
  closeStream();
  closeCustomSelect();
  $('#dialog-title').textContent = heading;
  $('#dialog-body').innerHTML = html;
  enhanceSelects($('#dialog-body'));
  if (!$('#dialog').open) $('#dialog').showModal();
}

function scopedTargets() {
  if (!state.activeEnv) return state.targets;
  return state.targets.filter((t) => t.env === state.activeEnv);
}

function scopedRuns() {
  if (!state.activeEnv) return state.runs;
  return state.runs.filter((r) => r.env === state.activeEnv);
}

// Group release targets by project (app); each project is released to one of its environments.
function groupByApp(targets) {
  const groups = new Map();
  for (const t of targets) {
    if (!groups.has(t.app)) groups.set(t.app, { app: t.app, category: t.category, targets: [] });
    groups.get(t.app).targets.push(t);
  }
  return [...groups.values()];
}

function artifactSummary(art) {
  if (!art?.path) return '';
  if (!art.exists) return '未构建';
  const from = art.builtFrom ? ` · 构建自 ${art.builtFrom.branch} @ ${art.builtFrom.commit}` : '';
  return `${art.type} · ${formatSize(art.sizeBytes)} · ${formatShortTime(art.mtime)}${from}`;
}

// Everything about one target that is not needed at a glance, plus its configuration actions.
function renderTargetDetail(t) {
  const branchRule = t.expectedBranch
    ? `${esc(t.expectedBranch)}${t.strictBranch ? ' <span class="tag">严格分支</span>' : ''}`
    : t.expectedBranchPattern ? `建议包含 ${esc(t.expectedBranchPattern)}` : '不限制，发布时选择';
  const hosts = t.hosts
    .map((h) => `<div>${esc(h.sshTarget)} → ${esc(h.remoteDir || '-')}</div>`)
    .join('');
  const extra = (t.extraRepos || [])
    .map((r) => `<dt>关联仓库</dt><dd class="mono">${esc(r.name)}：${esc(r.git?.branch || '未知')}${
      r.expectedBranch && r.git?.branch !== r.expectedBranch ? `（发布时切到 ${esc(r.expectedBranch)}）` : ''
    }</dd>`)
    .join('');
  const art = t.artifact;
  return `<div class="env-detail">
    <dl>
      <dt>发布分支</dt><dd class="mono">${branchRule}</dd>
      <dt>服务器</dt><dd class="mono">${hosts || '-'}</dd>
      <dt>发布脚本</dt><dd class="mono">${esc(t.scriptPath)}${t.scriptExists ? '' : ' <span class="tag bad">不存在</span>'}</dd>
      ${art?.path ? `<dt>本地产物</dt><dd class="mono">${esc(art.path)}<small>${esc(artifactSummary(art))}</small></dd>` : ''}
      ${extra}
      ${t.notes ? `<dt>说明</dt><dd>${esc(t.notes)}</dd>` : ''}
    </dl>
    <div class="env-detail-actions">
      <button type="button" data-action="edit-script" data-id="${esc(t.id)}">编辑脚本</button>
      <button type="button" data-action="edit-target" data-id="${esc(t.id)}">编辑配置</button>
      <button type="button" data-action="check-ssh" data-id="${esc(t.id)}">测试连通</button>
    </div>
  </div>`;
}

function renderProjectTable(targets) {
  const projects = groupByApp(targets);
  if (!projects.length) {
    return '<p class="empty">当前环境下还没有发布目标，点击右上角「+ 新增目标」创建。</p>';
  }
  const rows = projects.map((p) => {
    const first = p.targets[0];
    const commitText = first.git?.commit
      ? `${first.git.commit} · ${first.git.commitSubject || ''}`
      : (first.git?.error || '');

    const envLines = p.targets.map((t) => {
      const open = state.expanded.has(t.id);
      const status = t.activeRunId ? statusBadge('running') : branchBadge(t);
      const last = t.lastRun
        ? `<span class="env-line-last" title="最近发布：${esc(formatTime(t.lastRun.startedAt))}">${statusBadge(t.lastRun.status)} ${esc(formatShortTime(t.lastRun.startedAt))}</span>`
        : '<span class="env-line-last muted">未发布过</span>';
      const main = t.activeRunId
        ? `<button type="button" data-action="view-run" data-id="${esc(t.activeRunId)}">查看日志</button>`
        : `<button type="button" class="primary" data-action="open-release" data-id="${esc(t.id)}" ${t.scriptExists ? '' : 'disabled'}>发布</button>`;
      return `<div class="env-line">
        <span class="env-line-name" title="${esc(t.hosts.map((h) => h.label).join(' / '))} · ${esc(t.platform)}">${esc(t.envLabel)}</span>
        ${status}${last}
        <span class="env-line-actions">
          <button type="button" class="link-action" data-action="toggle-detail" data-id="${esc(t.id)}" aria-expanded="${open}">${open ? '收起' : '详情'}</button>
          ${main}
        </span>
      </div>${open ? renderTargetDetail(t) : ''}`;
    });

    return `<tr>
      <td class="cell-clip">
        <strong>${esc(p.app)}</strong>
        <span class="tag">${esc(p.category)}</span>
        <small class="mono" title="${esc(first.projectDir)}">${esc(first.projectDir)}</small>
      </td>
      <td class="cell-clip cell-git">
        <span class="mono" title="${esc(first.git?.branch || '')}">${esc(first.git?.branch || '未知')}</span>
        <small class="mono" title="${esc(commitText)}">${esc(commitText)}</small>
      </td>
      <td class="env-lines">${envLines.join('')}</td>
    </tr>`;
  });

  return `<div class="table-wrap"><table>
    <thead>
      <tr>
        <th scope="col">项目</th>
        <th scope="col">仓库当前分支 / 提交</th>
        <th scope="col">发布环境</th>
      </tr>
    </thead>
    <tbody>${rows.join('')}</tbody>
  </table></div>`;
}

function renderRunTable(items, emptyText = '还没有发布记录。') {
  if (!items.length) return `<p class="empty">${esc(emptyText)}</p>`;
  const rows = items.map((r) => {
    const optFlags = (r.options || []).map((o) => o.flag).join(' ') || '-';
    return `<tr>
      <td>
        <strong>${esc(r.targetName)}</strong>
        <small class="mono">${esc((r.hosts || []).join(', '))}</small>
      </td>
      <td class="mono">
        ${esc(r.gitSnapshot?.branch || '-')}
        <small class="mono">${esc(r.gitSnapshot?.commit || '')}</small>
      </td>
      <td class="mono">${esc(optFlags)}</td>
      <td>${statusBadge(r.status)}</td>
      <td class="mono">${durationCell(r)}</td>
      <td>${esc(formatTime(r.startedAt))}</td>
      <td>
        <button data-action="view-run" data-id="${esc(r.id)}">${r.status === 'running' ? '实时日志' : '日志'}</button>
        ${r.status !== 'running' && state.targets.some((t) => t.id === r.targetId)
          ? `<button data-action="rerun" data-id="${esc(r.id)}" title="用相同的服务器和选项再发布一次（仍需确认）">重新发布</button>`
          : ''}
      </td>
    </tr>`;
  });

  return `<div class="table-wrap"><table>
    <thead>
      <tr>
        <th scope="col">发布目标</th>
        <th scope="col">分支 / Commit</th>
        <th scope="col">参数</th>
        <th scope="col">状态</th>
        <th scope="col">耗时</th>
        <th scope="col">开始时间</th>
        <th scope="col">操作</th>
      </tr>
    </thead>
    <tbody>${rows.join('')}</tbody>
  </table></div>`;
}

function renderLiveBanner() {
  const banner = $('#live-banner');
  banner.hidden = state.activeRuns.length === 0;
  banner.innerHTML = state.activeRuns
    .map((r) => `<div class="live-item">
      <span>正在发布：<strong>${esc(r.targetName)}</strong>（${esc((r.hosts || []).join(', '))}）</span>
      <button data-action="view-run" data-id="${esc(r.id)}">查看实时日志</button>
    </div>`)
    .join('');
}

function renderOverview() {
  const targets = scopedTargets();
  const runs = scopedRuns();
  const envObj = state.environments.find((e) => e.id === state.activeEnv);
  const subtitle = envObj
    ? `${envObj.label}${envObj.description ? ` — ${envObj.description}` : ''}`
    : '全部环境。在左侧切换环境可只看其中一个。';

  return `
    <div class="title">
      <div>
        <h1>发布</h1>
        <p class="muted">${esc(subtitle)}</p>
      </div>
      <div class="title-actions">
        <button type="button" data-action="add-target">+ 新增目标</button>
      </div>
    </div>
    <article class="card">${renderProjectTable(targets)}</article>
    <article class="card">
      <div class="card-head">
        <h2>最近发布</h2>
        <button data-page="history">全部记录</button>
      </div>
      ${renderRunTable(runs.slice(0, 6))}
    </article>`;
}

function renderHistory() {
  const targets = scopedTargets();
  let items = scopedRuns();
  if (state.historyTargetFilter) {
    items = items.filter((r) => r.targetId === state.historyTargetFilter);
  }
  if (state.historyStatusFilter) {
    items = items.filter((r) => r.status === state.historyStatusFilter);
  }

  return `
    <div class="title">
      <div>
        <h1>发布记录</h1>
        <p class="muted">最近 100 条发布的分支、参数、耗时与完整日志；记录默认保留 30 天。</p>
      </div>
    </div>
    <article class="card">
      <div class="card-head">
        <h2>${items.length} 条记录</h2>
        <div class="filters">
          <select id="history-target-filter" aria-label="按目标筛选">
            <option value="">当前环境所有目标</option>
            ${targets
              .map(
                (t) =>
                  `<option value="${esc(t.id)}" ${state.historyTargetFilter === t.id ? 'selected' : ''}>${esc(t.name)}</option>`
              )
              .join('')}
          </select>
          <select id="history-status-filter" aria-label="按状态筛选">
            <option value="">所有状态</option>
            <option value="success" ${state.historyStatusFilter === 'success' ? 'selected' : ''}>成功</option>
            <option value="failed" ${state.historyStatusFilter === 'failed' ? 'selected' : ''}>失败</option>
            <option value="running" ${state.historyStatusFilter === 'running' ? 'selected' : ''}>执行中</option>
            <option value="cancelled" ${state.historyStatusFilter === 'cancelled' ? 'selected' : ''}>已停止</option>
            <option value="interrupted" ${state.historyStatusFilter === 'interrupted' ? 'selected' : ''}>已中断</option>
          </select>
        </div>
      </div>
      ${renderRunTable(items, '没有符合筛选条件的发布记录。')}
    </article>`;
}

function renderSshPage() {
  const keyRows = state.sshKeys.map((k) => `<tr>
    <td><strong>${esc(k.name)}</strong><small class="mono">${esc(k.pubPath)}</small></td>
    <td><span class="tag">${esc(k.type || 'key')}</span></td>
    <td class="mono">${esc(k.fingerprint || k.comment || '-')}</td>
    <td>${k.hasPrivateKey ? '<span class="tag good">配对完整</span>' : '<span class="tag warn">缺少私钥</span>'}</td>
    <td><button type="button" data-action="copy-pubkey" data-id="${esc(k.name)}">复制公钥</button></td>
  </tr>`);

  const keysCard = `
    <article class="card">
      <div class="card-head">
        <h2>本机 SSH 公钥 (~/.ssh/*.pub)</h2>
        <button type="button" data-action="gen-ssh-key">+ 生成 ed25519 密钥</button>
      </div>
      ${
        keyRows.length
          ? `<div class="table-wrap"><table>
              <thead><tr><th>密钥</th><th>类型</th><th>指纹</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>${keyRows.join('')}</tbody>
            </table></div>`
          : '<p class="empty">本机 ~/.ssh/ 下尚未发现公钥，点击右上角「+ 生成 ed25519 密钥」即可创建。</p>'
      }
    </article>`;

  const hostRows = state.sshHosts.map((h) => {
    const test = state.sshTestResults[h.alias];
    const testHtml = !test
      ? '<span class="muted">未测试</span>'
      : test.loading
        ? '<span class="tag warn">测试中…</span>'
        : test.ok
          ? `<span class="tag good">免密正常 · ${test.latencyMs}ms</span>`
          : `<span class="tag bad" title="${esc(test.error)}">未连通</span>`;

    return `<tr>
      <td><strong class="mono">${esc(h.alias)}</strong></td>
      <td class="mono">${esc(h.hostName || '-')}</td>
      <td class="mono">${esc(h.user || '-')}${h.port && h.port !== 22 ? `:${h.port}` : ''}</td>
      <td class="mono">${esc(h.identityFile || '默认密钥')}</td>
      <td>${testHtml}</td>
      <td>
        <button type="button" data-action="test-ssh-host" data-id="${esc(h.alias)}">测试免密</button>
        <button type="button" class="primary" data-action="push-ssh-key" data-id="${esc(h.alias)}">推送公钥</button>
        <button type="button" data-action="edit-ssh-host" data-id="${esc(h.alias)}">编辑</button>
      </td>
    </tr>`;
  });

  const hostsCard = `
    <article class="card">
      <div class="card-head">
        <h2>服务器别名配置 (~/.ssh/config)</h2>
        <button type="button" data-action="add-ssh-host">+ 新增 SSH 别名</button>
      </div>
      ${
        hostRows.length
          ? `<div class="table-wrap"><table>
              <thead><tr><th>Host 别名</th><th>服务器地址</th><th>用户 / 端口</th><th>指定密钥</th><th>免密状态</th><th>操作</th></tr></thead>
              <tbody>${hostRows.join('')}</tbody>
            </table></div>`
          : '<p class="empty">~/.ssh/config 尚未配置服务器别名。</p>'
      }
    </article>`;

  return `
    <div class="title">
      <div>
        <h1>SSH 免密配置</h1>
        <p class="muted">管理本机 SSH 公钥与 ~/.ssh/config，支持向 Linux 与 Windows 服务器一键推送公钥并验证免密登录。</p>
      </div>
      <div class="title-actions">
        <button type="button" class="primary" data-action="push-ssh-key">一键配置免密</button>
      </div>
    </div>
    ${keysCard}
    ${hostsCard}`;
}

function render() {
  $('#location').textContent = PAGES[state.page] || PAGES.overview;
  $('#env-crumb').textContent = getEnvLabel(state.activeEnv);
  syncEnvSelector();

  document.querySelectorAll('nav button').forEach((btn) => {
    if (btn.dataset.page === state.page) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  renderLiveBanner();

  if (state.page === 'overview') $('#view').innerHTML = renderOverview();
  else if (state.page === 'history') $('#view').innerHTML = renderHistory();
  else if (state.page === 'ssh') $('#view').innerHTML = renderSshPage();
  else if (state.page === 'branches') $('#view').innerHTML = renderBranchesPage();
  enhanceSelects($('#view'));
}

// ---------- Branch management ----------

async function loadRepos() {
  state.reposLoading = true;
  if (state.page === 'branches') render();
  try {
    const { repos, roots } = await api('/api/repos');
    state.repos = repos || [];
    state.repoRoots = roots || [];
    state.reposLoaded = true;
  } catch (err) {
    showMessage(`读取仓库状态失败：${err.message}`, 'bad-box');
  } finally {
    state.reposLoading = false;
    if (state.page === 'branches') render();
  }
}

function scopedRepos() {
  // Repositories of the current environment's targets, then (optionally) the other repositories
  // of the source folders, which belong to no environment.
  const names = new Set(scopedTargets().map((t) => t.name));
  return state.repos.filter((r) => {
    const usedBy = r.usedBy || [];
    if (!usedBy.length) return state.showOtherRepos;
    return !state.activeEnv || usedBy.some((u) => names.has(u.replace(/（关联）$/, '')));
  });
}

function syncBadge(r) {
  if (!r.upstream) return '<span class="tag warn">无远程跟踪</span>';
  const parts = [];
  if (r.behind > 0) parts.push(`<span class="tag warn">落后 ${r.behind}</span>`);
  if (r.ahead > 0) parts.push(`<span class="tag">领先 ${r.ahead}</span>`);
  if (!parts.length) parts.push('<span class="tag good">已同步</span>');
  return `<div class="tag-row" title="对比 ${esc(r.upstream)}">${parts.join('')}</div>`;
}

function renderBranchesPage() {
  const repos = scopedRepos();
  let body;
  if (!state.reposLoaded) {
    body = `<p class="empty">${state.reposLoading ? '正在读取仓库状态…' : '尚未读取仓库状态。'}</p>`;
  } else if (!repos.length) {
    body = '<p class="empty">没有可显示的仓库。</p>';
  } else {
    const rows = repos.map((r) => {
      const busy = state.repoBusy[r.id] || (r.busy ? '分支操作中' : '');
      const locked = Boolean(busy) || r.releasing;
      if (!r.ok) {
        return `<tr><td><strong>${esc(r.name)}</strong><small class="mono">${esc(r.dir)}</small></td>
          <td colspan="5"><span class="tag bad">${esc(r.error || '不可用')}</span></td></tr>`;
      }
      const state1 = busy
        ? `<span class="tag warn">${esc(busy)}…</span>`
        : r.releasing
          ? '<span class="tag warn">发布中</span>'
          : r.dirtyCount > 0
            ? `<span class="tag warn">未提交 ${r.dirtyCount}</span>`
            : '<span class="tag good">干净</span>';
      const updateTitle = r.dirtyCount > 0
        ? '工作区有未提交的改动'
        : !r.upstream ? '当前分支没有关联远程分支' : 'git fetch + 快进合并';
      return `<tr>
        <td class="cell-repo" title="${esc(r.dir)}"><strong>${esc(r.name)}</strong>
          <small title="${esc((r.usedBy || []).join('、'))}">${esc((r.usedBy || []).join('、') || '未用于发布目标')}</small></td>
        <td class="mono"><strong>${esc(r.branch)}</strong></td>
        <td>${syncBadge(r)}</td>
        <td>${state1}</td>
        <td class="mono cell-commit">${esc(r.commit)}<small title="${esc(r.subject || '')}">${esc(r.subject || '')}</small></td>
        <td>
          <button type="button" data-action="repo-fetch" data-id="${esc(r.id)}" ${locked ? 'disabled' : ''}>抓取</button>
          <button type="button" class="primary" data-action="repo-update" data-id="${esc(r.id)}" title="${esc(updateTitle)}"
            ${locked || r.dirtyCount > 0 || !r.upstream ? 'disabled' : ''}>更新</button>
          <button type="button" data-action="repo-switch" data-id="${esc(r.id)}"
            ${locked || r.dirtyCount > 0 ? 'disabled' : ''}>切换分支</button>
        </td>
      </tr>`;
    });
    body = `<div class="table-wrap"><table>
      <thead><tr><th>仓库 / 发布目标</th><th>当前分支</th><th>与远程</th><th>工作区</th><th>最新提交</th><th>操作</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>`;
  }

  const anyBusy = Object.keys(state.repoBusy).length > 0;
  const otherCount = state.repos.filter((r) => !(r.usedBy || []).length).length;
  return `
    <div class="title">
      <div>
        <h1>分支管理</h1>
        <p class="muted">${esc(state.repoRoots.join('、') || '源文件夹')} 下的仓库，发布目标用到的排在前面。只做快进合并，有未提交改动或正在发布时不允许操作；「与远程」以最近一次抓取为准。</p>
      </div>
      <div class="title-actions">
        ${otherCount ? `<label class="check-item toggle-inline"><input type="checkbox" id="show-other-repos" ${state.showOtherRepos ? 'checked' : ''}><span>显示其他仓库（${otherCount}）</span></label>` : ''}
        <button type="button" class="primary" data-action="repo-fetch-all" ${anyBusy || !repos.length ? 'disabled' : ''}>全部抓取（${repos.filter((r) => r.ok).length}）</button>
      </div>
    </div>
    <article class="card">${body}</article>`;
}

function renderGitSteps(steps) {
  return (steps || [])
    .map((s) => `${s.ok ? '✓' : '✗'} ${s.label}${s.output ? `\n${s.output.replace(/^/gm, '    ')}` : ''}`)
    .join('\n');
}

function showGitResult(title, repo, result, error) {
  const lockNote = result?.lockfilesChanged?.length
    ? `<div class="notice warn-box" style="margin:0 0 10px;">依赖锁文件有变化（${esc(result.lockfilesChanged.join('、'))}），发布前请在仓库里重新执行 npm ci。</div>`
    : '';
  const head = error
    ? `<div class="notice bad-box" style="margin:0 0 10px;">${esc(error)}</div>`
    : `<div class="notice" style="margin:0 0 10px;">完成：当前分支 <strong class="mono">${esc(result?.status?.branch || '')}</strong> @ <span class="mono">${esc(result?.status?.commit || '')}</span></div>`;
  const steps = renderGitSteps(error ? result?.steps : result?.steps);
  openDialog(`${title} · ${repo.name}`, `${head}${lockNote}${steps ? `<pre class="log">${esc(steps)}</pre>` : ''}`);
}

async function runRepoOp(repoId, label, url, body) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo) return { ok: false };
  state.repoBusy[repoId] = label;
  render();
  try {
    const result = await api(url, { method: 'POST', body: JSON.stringify(body || {}) });
    const i = state.repos.findIndex((r) => r.id === repoId);
    if (i >= 0 && result.status) state.repos[i] = { ...result.status, releasing: state.repos[i].releasing };
    return { ok: true, repo, result };
  } catch (err) {
    return { ok: false, repo, error: err.message, result: err.data };
  } finally {
    delete state.repoBusy[repoId];
    render();
  }
}

async function repoFetch(repoId) {
  const r = await runRepoOp(repoId, '抓取中', `/api/repos/${encodeURIComponent(repoId)}/fetch`);
  if (!r.ok && r.repo) showGitResult('抓取失败', r.repo, r.result, r.error);
  else if (r.ok) showMessage(`${r.repo.name} 已抓取远程分支信息`);
}

async function repoUpdate(repoId) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo || !confirm(`更新 ${repo.name} 的当前分支 ${repo.branch}？\n（git fetch + 快进合并 ${repo.upstream}）`)) return;
  const r = await runRepoOp(repoId, '更新中', `/api/repos/${encodeURIComponent(repoId)}/update`);
  showGitResult(r.ok ? '更新完成' : '更新失败', r.repo, r.result, r.ok ? null : r.error);
  refreshAll(true);
}

async function repoFetchAll() {
  const ids = scopedRepos().filter((r) => r.ok && !r.releasing).map((r) => r.id);
  const failed = [];
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const r = await runRepoOp(id, '抓取中', `/api/repos/${encodeURIComponent(id)}/fetch`);
      if (!r.ok) failed.push(`${r.repo?.name || id}：${r.error}`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]); // 4 at a time
  showMessage(
    failed.length ? `抓取完成，${failed.length} 个失败：${failed.join('；')}` : `已抓取 ${ids.length} 个仓库`,
    failed.length ? 'warn-box' : ''
  );
}

async function openSwitchBranchModal(repoId) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo) return;
  openDialog(`切换分支 · ${repo.name}`, '<p class="muted">正在读取分支列表…</p>');
  let data;
  try {
    data = await api(`/api/repos/${encodeURIComponent(repoId)}/branches`);
  } catch (err) {
    $('#dialog-body').innerHTML = `<div class="notice bad-box">读取分支失败：${esc(err.message)}</div>`;
    return;
  }
  const expected = [...new Set(state.targets
    .filter((t) => (repo.usedBy || []).includes(t.name) && t.expectedBranch)
    .map((t) => t.expectedBranch))];
  const opts = [
    ...data.local.filter((b) => b.name !== data.current).map((b) =>
      `<option value="${esc(b.name)}">本地 · ${esc(b.name)}${b.upstream ? '' : '（无远程跟踪）'}</option>`),
    ...data.remoteOnly.map((name) => `<option value="${esc(name)}">远程 · ${esc(name)}</option>`),
  ];
  $('#dialog-body').innerHTML = `
    <form id="switch-form" class="fields">
      <div id="switch-err"></div>
      <p class="muted" style="font-size:13px;">当前分支：<strong class="mono">${esc(data.current || '-')}</strong>
        ${expected.length ? `　发布目标要求：<span class="mono">${esc(expected.join('、'))}</span>` : ''}</p>
      <label>
        切换到
        <select id="switch-branch">${opts.join('') || '<option value="">没有其他分支</option>'}</select>
      </label>
      <label class="check-item" style="font-weight:400;">
        <input type="checkbox" id="switch-pull" checked>
        <span>切换后自动更新到远程最新（快进合并）<small>从远程新建的分支本身就是最新的</small></span>
      </label>
      <p class="muted" style="font-size:12px;">列表基于最近一次抓取；切换时会先自动抓取远程。</p>
      <div class="dialog-actions">
        <button type="button" id="switch-cancel">取消</button>
        <button type="submit" class="primary" id="switch-submit" ${opts.length ? '' : 'disabled'}>切换</button>
      </div>
    </form>`;
  enhanceSelects($('#dialog-body'));
  $('#switch-cancel').onclick = () => $('#dialog').close();
  $('#switch-form').onsubmit = async (e) => {
    e.preventDefault();
    const branch = $('#switch-branch').value;
    if (!branch) return;
    const pull = $('#switch-pull').checked;
    $('#dialog').close();
    const r = await runRepoOp(repoId, '切换中', `/api/repos/${encodeURIComponent(repoId)}/checkout`, { branch, pull });
    showGitResult(r.ok ? '切换完成' : '切换失败', r.repo, r.result, r.ok ? null : r.error);
    refreshAll(true);
  };
}

// ---------- Release Modal ----------

// Release dialog: pick the project, then the environment (= release target) to publish it to.
// `targetId` preselects a specific target; `app` preselects a project (env defaults to the sidebar env).
// `preset` = { hosts: [id], options: [id] } restores the choices of an earlier run of `targetId`.
function openReleaseModal({ targetId, app, preset } = {}) {
  if (!state.targets.length) return;
  const projects = groupByApp(state.targets);
  const byId = state.targets.find((t) => t.id === targetId);
  const scoped = scopedTargets();
  const initialApp = byId?.app || app || (scoped[0] || state.targets[0]).app;

  openDialog(
    '发起发布',
    `<form id="release-form" class="fields">
      <label>
        发布项目
        <select id="rel-app">
          ${projects
            .map((p) => `<option value="${esc(p.app)}" ${p.app === initialApp ? 'selected' : ''}>${esc(p.app)} · ${esc(p.category)}</option>`)
            .join('')}
        </select>
      </label>
      <div>
        <div style="font-weight:500;margin-bottom:6px;font-size:14px;">发布环境</div>
        <div id="rel-envs" class="env-cards" role="radiogroup" aria-label="发布环境"></div>
      </div>
      <div id="rel-branch-wrap"></div>
      <div id="rel-alerts"></div>
      <div id="rel-hosts-wrap"></div>
      <div id="rel-options-wrap"></div>
      <div>
        <div class="muted" style="margin-bottom:5px;font-size:13px;">将执行的本地命令</div>
        <div class="review mono" id="rel-preview">计算中…</div>
      </div>
      <div class="dialog-actions">
        <button type="button" id="rel-cancel">取消</button>
        <button type="submit" class="primary" id="rel-submit">确认并开始发布</button>
      </div>
    </form>`
  );

  const appSelect = $('#rel-app');
  const envsEl = $('#rel-envs');
  const branchWrap = $('#rel-branch-wrap');
  const releaseInfo = {}; // target id -> /release-info response (or { error })
  const alertsEl = $('#rel-alerts');
  const hostsWrap = $('#rel-hosts-wrap');
  const optionsWrap = $('#rel-options-wrap');
  const previewEl = $('#rel-preview');
  const submitBtn = $('#rel-submit');

  function getSelectedTarget() {
    const checked = envsEl.querySelector('input[name="rel-target"]:checked');
    return checked ? state.targets.find((t) => t.id === checked.value) : null;
  }

  function collectSelection() {
    const hosts = Array.from(document.querySelectorAll('input[name="rel-host"]:checked')).map(
      (el) => el.value
    );
    const options = {};
    document.querySelectorAll('input[name="rel-opt"]').forEach((el) => {
      options[el.value] = el.checked;
    });
    const branchEl = $('#rel-branch');
    const updateEl = $('#rel-update');
    return {
      hosts,
      options,
      branch: branchEl ? branchEl.value : '',
      update: updateEl ? updateEl.checked && !options.skipBuild : false,
    };
  }

  // Branch section: release branch (locked for strict targets), current state, update-before-release.
  function renderBranchSection(t) {
    const info = releaseInfo[t.id];
    if (!info) {
      branchWrap.innerHTML = '<div class="muted" style="font-size:13px;">正在读取分支信息…</div>';
      return;
    }
    if (info.error) {
      branchWrap.innerHTML = `<div class="notice bad-box" style="margin:0;">读取分支信息失败：${esc(info.error)}</div>`;
      return;
    }
    const branchField = info.strictBranch
      ? `<div class="branch-lock"><span class="mono">${esc(info.strictBranch)}</span><span class="tag">严格分支</span></div>
         <input type="hidden" id="rel-branch" value="${esc(info.strictBranch)}">`
      : `<select id="rel-branch">${info.branches
          .map((b) => `<option value="${esc(b)}" ${b === info.current ? 'selected' : ''}>${esc(b)}</option>`)
          .join('')}</select>`;
    branchWrap.innerHTML = `<div class="fields" style="gap:8px;">
      <label>发布分支${branchField}</label>
      <div class="muted" id="rel-branch-state" style="font-size:13px;"></div>
      <div id="rel-last" class="rel-last"></div>
      <label class="check-item" style="font-weight:400;">
        <input type="checkbox" id="rel-update" checked>
        <span>发布前更新到远程最新（git fetch + 快进合并）<small id="rel-update-note">服务器上的代码不会自动更新，建议保持勾选</small></span>
      </label>
    </div>`;
    enhanceSelects(branchWrap);
    const sel = $('#rel-branch');
    if (sel && sel.tagName === 'SELECT') sel.onchange = updatePreview;
    $('#rel-update').onchange = updatePreview;
  }

  async function loadReleaseInfo(t) {
    if (releaseInfo[t.id]) return;
    try {
      releaseInfo[t.id] = await api(`/api/targets/${encodeURIComponent(t.id)}/release-info`);
    } catch (err) {
      releaseInfo[t.id] = { error: err.message };
    }
    if (getSelectedTarget()?.id === t.id) {
      renderBranchSection(t);
      updatePreview();
    }
  }

  // What this release adds on top of the last successful one to the same target.
  function renderLastRelease(info, branch) {
    const el = $('#rel-last');
    if (!el) return;
    const last = info.lastRelease;
    if (!last) {
      el.textContent = '这个环境还没有成功发布过。';
      return;
    }
    const head = `上次成功发布：<span class="mono">${esc(last.commit || '-')}</span>（${esc(formatShortTime(last.startedAt))}）`;
    if (last.newCommits == null || branch !== last.comparedBranch) {
      el.innerHTML = head;
    } else if (last.newCommits === 0) {
      el.innerHTML = `${head}，之后远程没有新提交。`;
    } else {
      const more = last.newCommits > last.subjects.length ? `\n… 共 ${last.newCommits} 个` : '';
      el.innerHTML = `${head}，之后有 <strong>${last.newCommits}</strong> 个新提交
        <details><summary>查看提交</summary><pre class="commit-list">${esc(last.subjects.join('\n') + more)}</pre></details>`;
    }
  }

  async function updatePreview() {
    const t = getSelectedTarget();
    if (!t) return;
    const { hosts, options, branch, update } = collectSelection();
    const info = releaseInfo[t.id];
    const ready = info && !info.error;
    const willSwitch = ready && branch && branch !== info.current;

    const alerts = [];
    if (!t.scriptExists) {
      alerts.push({ cls: 'bad-box', text: `脚本不存在：${t.scriptPath}（可点击「脚本」在线创建）` });
    }
    if (t.activeRunId) {
      alerts.push({ cls: 'warn-box', text: '该目标当前已有发布任务正在执行中。' });
    }
    if (t.repoBusyRun) {
      alerts.push({ cls: 'warn-box', text: `同仓库的「${t.repoBusyRun.targetName}」正在发布，同一个仓库一次只能发布一个环境，请等它结束。` });
    }
    let branchBlocked = !ready;
    if (ready) {
      const stateEl = $('#rel-branch-state');
      const behind = info.behind > 0 ? `，比 ${info.upstream} 落后 ${info.behind} 个提交（以最近一次抓取为准）` : '';
      if (stateEl) {
        stateEl.innerHTML = willSwitch
          ? `仓库当前在 <span class="mono">${esc(info.current)}</span>，发布时会先切换到 <span class="mono">${esc(branch)}</span>`
          : `仓库当前就在 <span class="mono">${esc(info.current)}</span>${esc(behind)}`;
      }
      const updateEl = $('#rel-update');
      if (updateEl) {
        updateEl.disabled = Boolean(options.skipBuild);
        $('#rel-update-note').textContent = options.skipBuild
          ? '已勾选「跳过构建」：直接发布已有产物，不切换也不更新代码'
          : '服务器上的代码不会自动更新，建议保持勾选';
      }
      renderLastRelease(info, branch);
      branchBlocked = false;
      if (options.skipBuild) {
        const origin = info.artifactOrigin;
        if (origin && origin.branch !== branch) {
          branchBlocked = true;
          alerts.push({ cls: 'bad-box', text: `现有产物是用 ${origin.branch} 分支构建的（${origin.targetName}），不能跳过构建发布到 ${branch}。请取消「跳过构建」` });
        } else if (!t.artifact?.exists && t.artifact?.path) {
          alerts.push({ cls: 'warn-box', text: '本地还没有构建产物，跳过构建很可能失败' });
        } else if (!origin && t.artifact?.exists) {
          alerts.push({ cls: 'warn-box', text: `现有产物（${formatShortTime(t.artifact.mtime)}）不是通过本平台构建的，无法确认它来自哪个分支，请自行确认后再跳过构建` });
        }
      }
      if (info.strictBranch && !info.branchExists) {
        branchBlocked = true;
        alerts.push({ cls: 'bad-box', text: `仓库里找不到严格分支 ${info.strictBranch}（本地和远程都没有），请检查目标配置` });
      }
      if (options.skipBuild && willSwitch) {
        branchBlocked = true;
        alerts.push({ cls: 'bad-box', text: `勾选「跳过构建」时不能切换分支（当前 ${info.current}），请取消「跳过构建」` });
      }
      if (info.dirtyCount > 0 && (willSwitch || update)) {
        branchBlocked = true;
        alerts.push({ cls: 'bad-box', text: `工作区有 ${info.dirtyCount} 个未提交改动，不能切换或更新分支。请先到「分支管理」处理，或取消「发布前更新」` });
      } else if (info.dirtyCount > 0) {
        alerts.push({ cls: 'warn-box', text: `工作区有 ${info.dirtyCount} 个未提交改动，将直接用当前代码构建` });
      }
    }
    if (options.releaseCommon && t.extraRepos?.length) {
      for (const r of t.extraRepos) {
        if (r.git?.branch && r.expectedBranch && r.git.branch !== r.expectedBranch) {
          alerts.push({ cls: 'warn-box', text: `关联仓库 ${r.name} 当前在 ${r.git.branch}，发布时会切换到 ${r.expectedBranch}` });
        }
      }
    }
    alertsEl.innerHTML = alerts
      .map((a) => `<div class="notice ${a.cls}" style="margin:0 0 8px;">${esc(a.text)}</div>`)
      .join('');

    const blocked =
      !t.scriptExists ||
      Boolean(t.activeRunId) ||
      Boolean(t.repoBusyRun) ||
      branchBlocked ||
      (t.hostArgMode !== 'none' && hosts.length === 0);

    try {
      const prev = await api(`/api/targets/${encodeURIComponent(t.id)}/preview`, {
        method: 'POST',
        body: JSON.stringify({ hosts, options }),
      });
      const gitLines = [];
      if (ready && !options.skipBuild) {
        if (willSwitch || update) gitLines.push('git fetch --prune origin');
        if (willSwitch) gitLines.push(`git checkout ${branch}`);
        if (update) gitLines.push('git merge --ff-only @{u}');
      }
      previewEl.textContent = [`cd ${prev.cwd}`, ...gitLines, prev.displayCommand].join('\n');
      submitBtn.disabled = blocked;
    } catch (err) {
      previewEl.textContent = `参数错误：${err.message}`;
      submitBtn.disabled = true;
    }
  }

  function renderFields() {
    const t = getSelectedTarget();
    if (!t) return;
    const usePreset = Boolean(preset) && t.id === targetId;
    renderBranchSection(t);
    loadReleaseInfo(t);

    if (t.hostArgMode === 'none') {
      const h = t.hosts[0];
      hostsWrap.innerHTML = h
        ? `<div class="muted" style="font-size:13px;">目标服务器：<strong class="mono">${esc(h.sshTarget)}</strong> → <span class="mono">${esc(h.remoteDir)}</span></div>`
        : '';
    } else {
      hostsWrap.innerHTML = `<div style="font-weight:500;margin-bottom:6px;">目标服务器</div>
        <div class="check-group">
          ${t.hosts
            .map(
              (h) => `<label class="check-item">
                <input type="checkbox" name="rel-host" value="${esc(h.id)}" ${(usePreset ? preset.hosts.includes(h.id) : h.defaultSelected !== false) ? 'checked' : ''}>
                <span><strong>${esc(h.label)}</strong> <span class="mono muted">(${esc(h.sshTarget)} · ${esc(h.remoteDir)})</span></span>
              </label>`
            )
            .join('')}
        </div>`;
    }

    if (t.options.length > 0) {
      optionsWrap.innerHTML = `<div style="font-weight:500;margin-bottom:6px;">发布选项</div>
        <div class="check-group">
          ${t.options
            .map(
              (o) => `<label class="check-item">
                <input type="checkbox" name="rel-opt" value="${esc(o.id)}" ${(usePreset ? preset.options.includes(o.id) : o.default) ? 'checked' : ''}>
                <span><strong>${esc(o.label)}</strong><small>${esc(o.description || '')}</small></span>
              </label>`
            )
            .join('')}
        </div>`;
    } else {
      optionsWrap.innerHTML = '';
    }

    hostsWrap.querySelectorAll('input').forEach((el) => (el.onchange = updatePreview));
    optionsWrap.querySelectorAll('input').forEach((el) => (el.onchange = updatePreview));
    updatePreview();
  }

  function renderEnvChoices(preferredTargetId) {
    const list = state.targets.filter((t) => t.app === appSelect.value);
    const pick =
      list.find((t) => t.id === preferredTargetId) ||
      list.find((t) => state.activeEnv && t.env === state.activeEnv) ||
      list[0];
    envsEl.innerHTML = list
      .map((t) => {
        const status = t.activeRunId ? statusBadge('running') : branchBadge(t);
        return `<label class="env-card">
          <input type="radio" name="rel-target" value="${esc(t.id)}" ${t.id === pick?.id ? 'checked' : ''}>
          <span class="env-card-body">
            <strong>${esc(t.envLabel)}</strong>
            <small class="mono">${esc(t.hosts.map((h) => h.label).join(' / '))} · ${esc(t.platform)}</small>
            <span class="env-card-status">${status}</span>
          </span>
        </label>`;
      })
      .join('');
    envsEl.querySelectorAll('input[name="rel-target"]').forEach((el) => (el.onchange = renderFields));
    renderFields();
  }

  appSelect.onchange = () => renderEnvChoices();
  $('#rel-cancel').onclick = () => $('#dialog').close();
  $('#release-form').onsubmit = async (e) => {
    e.preventDefault();
    const t = getSelectedTarget();
    const { hosts, options, branch, update } = collectSelection();
    submitBtn.disabled = true;
    submitBtn.textContent = '正在启动…';
    try {
      const { run } = await api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({ targetId: t.id, hosts, options, branch, update }),
      });
      await refreshAll(true);
      openRunModal(run.id);
    } catch (err) {
      showMessage(`发起发布失败：${err.message}`, 'bad-box');
      submitBtn.disabled = false;
      submitBtn.textContent = '确认并开始发布';
    }
  };

  renderEnvChoices(byId?.id);
}

// ---------- Run Log Modal ----------

async function openRunModal(runId) {
  openDialog(
    '发布执行日志',
    `<div id="run-meta" class="meta-row">加载中…</div>
     <div id="run-cmd" class="review mono" style="margin-bottom:10px;"></div>
     <pre class="log" id="live-log" aria-live="polite">正在连接日志流…</pre>
     <div class="dialog-actions">
       <button id="copy-log-btn" type="button">复制日志</button>
       <button id="cancel-run-btn" type="button" class="danger" hidden>停止任务</button>
     </div>`
  );

  const metaEl = $('#run-meta');
  const cmdEl = $('#run-cmd');
  const logEl = $('#live-log');
  const cancelBtn = $('#cancel-run-btn');
  const copyBtn = $('#copy-log-btn');

  function updateHeader(run) {
    metaEl.innerHTML = `
      <strong>${esc(run.targetName)}</strong>
      ${statusBadge(run.status)}
      <span class="mono muted">分支 ${esc(run.gitSnapshot?.branch || '-')} @ ${esc(run.gitSnapshot?.commit || '-')}</span>
      <span class="muted">服务器：${esc((run.hosts || []).join(', '))}</span>
      <span class="muted">${run.status === 'running' ? '已用时' : '耗时'} ${durationCell(run)}</span>`;
    cmdEl.textContent = run.command || '';
    cancelBtn.hidden = run.status !== 'running';
  }

  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(logEl.textContent);
      copyBtn.textContent = '已复制';
      setTimeout(() => (copyBtn.textContent = '复制日志'), 1500);
    } catch {
      copyBtn.textContent = '复制失败';
    }
  };

  cancelBtn.onclick = async () => {
    if (!confirm('确认终止当前正在执行的发布任务？')) return;
    cancelBtn.disabled = true;
    cancelBtn.textContent = '正在停止…';
    try {
      await api(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
    } catch (err) {
      showMessage(`停止任务失败：${err.message}`, 'bad-box');
      cancelBtn.disabled = false;
      cancelBtn.textContent = '停止任务';
    }
  };

  state.currentLogRunId = runId;
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  state.eventSource = es;

  es.addEventListener('init', (ev) => {
    const payload = JSON.parse(ev.data);
    updateHeader(payload.run);
    logEl.textContent = payload.log || '';
    logEl.scrollTop = logEl.scrollHeight;
  });

  es.addEventListener('log', (ev) => {
    const payload = JSON.parse(ev.data);
    logEl.textContent += payload.chunk;
    logEl.scrollTop = logEl.scrollHeight;
  });

  es.addEventListener('done', (ev) => {
    const payload = JSON.parse(ev.data);
    updateHeader(payload.run);
    closeStream();
    refreshAll(true);
  });

  es.onerror = () => {
    closeStream();
  };
}

// ---------- Script Editor Modal ----------

function starterScriptTemplate(target) {
  const host = target.hosts?.[0];
  return `#!/usr/bin/env bash
# 发布脚本：${target.name}
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_dir"

echo "==> 开始构建 ${target.app}"
# TODO: 填写构建命令，例如 gradle bootJar 或 npm run build

echo "==> 上传到 ${host?.sshTarget || 'target-host'}:${host?.remoteDir || '/data/app'}"
# TODO: 填写 scp / ssh 发布命令

echo "==> 发布完成"
`;
}

async function openScriptEditorModal(targetId) {
  const target = state.targets.find((t) => t.id === targetId);
  if (!target) return;

  openDialog(`编辑发布脚本 · ${target.name}`, '<p class="muted">正在读取脚本…</p>');
  try {
    const data = await api(`/api/targets/${encodeURIComponent(targetId)}/script`);
    const docBlock = data.docContent
      ? `<details style="margin-bottom:10px;"><summary style="cursor:pointer;color:var(--green);font-size:13px;">查看关联说明文档 (${esc(data.docPath)})</summary><div class="notice" style="margin:8px 0 0;white-space:pre-wrap;font-size:13px;">${esc(data.docContent)}</div></details>`
      : '';

    $('#dialog-body').innerHTML = `
      <div class="meta-row">
        <span class="mono muted">${esc(data.scriptPath)}</span>
        ${data.scriptExists ? '<span class="tag good">已存在</span>' : '<span class="tag warn">文件尚未创建，保存后自动生成并赋予可执行权限</span>'}
      </div>
      ${docBlock}
      <div id="script-status"></div>
      <textarea id="script-editor" class="code-editor" spellcheck="false"></textarea>
      <div class="dialog-actions">
        ${!data.scriptExists ? '<button type="button" id="script-template-btn" class="spacer">填充脚本模板</button>' : '<span class="muted spacer" style="font-size:12px;">保存前自动执行 bash -n 语法检查并设置 chmod +x</span>'}
        <button type="button" id="script-check-btn">语法检查 (bash -n)</button>
        <button type="button" class="primary" id="script-save-btn">保存脚本</button>
      </div>`;

    const editor = $('#script-editor');
    const statusBox = $('#script-status');
    editor.value = data.scriptContent || '';

    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = editor.value.slice(0, start) + '  ' + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = start + 2;
      }
    });

    const tplBtn = $('#script-template-btn');
    if (tplBtn) {
      tplBtn.onclick = () => {
        editor.value = starterScriptTemplate(target);
        statusBox.innerHTML = '<div class="notice" style="margin:0 0 10px;">已填充基础 Bash 发布模板，可按需修改后保存。</div>';
      };
    }

    $('#script-check-btn').onclick = async () => {
      statusBox.innerHTML = '<div class="notice" style="margin:0 0 10px;">正在检查语法…</div>';
      try {
        const res = await api(`/api/targets/${encodeURIComponent(targetId)}/script/check`, {
          method: 'POST',
          body: JSON.stringify({ content: editor.value }),
        });
        statusBox.innerHTML = `<div class="notice ${res.ok ? '' : 'bad-box'}" style="margin:0 0 10px;">${esc(res.message)}</div>`;
      } catch (err) {
        statusBox.innerHTML = `<div class="notice bad-box" style="margin:0 0 10px;">${esc(err.message)}</div>`;
      }
    };

    $('#script-save-btn').onclick = async () => {
      const btn = $('#script-save-btn');
      btn.disabled = true;
      btn.textContent = '保存中…';
      try {
        const res = await api(`/api/targets/${encodeURIComponent(targetId)}/script`, {
          method: 'PUT',
          body: JSON.stringify({ content: editor.value }),
        });
        statusBox.innerHTML = `<div class="notice" style="margin:0 0 10px;">已保存到 ${esc(res.scriptPath)}（${res.bytes} 字节，已设可执行权限）</div>`;
        showMessage(`已更新脚本：${res.scriptPath}`);
        await refreshAll(true);
      } catch (err) {
        statusBox.innerHTML = `<div class="notice bad-box" style="margin:0 0 10px;">${esc(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '保存脚本';
      }
    };
  } catch (err) {
    $('#dialog-body').innerHTML = `<div class="notice bad-box">读取失败：${esc(err.message)}</div>`;
  }
}

// ---------- Target Create / Edit Modal ----------

// Editable list of rows (servers, release options). `cols`: [{ key, label, width, mono, list, check }].
// Returns a function that reads the rows back as objects.
function mountRowsEditor(el, cols, rows, addLabel) {
  el.style.setProperty('--cols', `${cols.map((c) => c.width || '1fr').join(' ')} 30px`);
  const rowHtml = (row = {}) => `<div class="rows-row">${cols
    .map((c) => c.check
      ? `<input type="checkbox" data-k="${c.key}" aria-label="${esc(c.label)}" ${(row[c.key] ?? c.checkedByDefault) ? 'checked' : ''}>`
      : `<input type="text" data-k="${c.key}" class="${c.mono ? 'mono' : ''}" value="${esc(row[c.key] ?? '')}" aria-label="${esc(c.label)}" placeholder="${esc(c.placeholder || '')}" ${c.list ? `list="${c.list}"` : ''}>`)
    .join('')}<button type="button" class="rows-del" aria-label="删除这一行" title="删除这一行">×</button></div>`;
  el.innerHTML = `<div class="rows-head">${cols.map((c) => `<span>${esc(c.label)}</span>`).join('')}<span></span></div>
    <div class="rows-body">${rows.map(rowHtml).join('')}</div>
    <button type="button" class="link-action rows-add">+ ${esc(addLabel)}</button>`;
  const body = el.querySelector('.rows-body');
  el.addEventListener('click', (e) => {
    if (e.target.closest('.rows-del')) e.target.closest('.rows-row').remove();
    else if (e.target.closest('.rows-add')) {
      body.insertAdjacentHTML('beforeend', rowHtml());
      body.lastElementChild.querySelector('input').focus();
    }
  });
  return () => Array.from(body.querySelectorAll('.rows-row')).map((rowEl) => {
    const row = {};
    rowEl.querySelectorAll('[data-k]').forEach((input) => {
      row[input.dataset.k] = input.type === 'checkbox' ? input.checked : input.value.trim();
    });
    return row;
  });
}

function openTargetFormModal(existingTarget = null) {
  const isEdit = Boolean(existingTarget);
  const defaultEnv = existingTarget?.env || state.activeEnv || state.environments[0]?.id || '';
  if (!state.environments.length) {
    showMessage('请先在左侧「管理」里新增一个环境。', 'warn-box');
    return;
  }

  openDialog(
    isEdit ? `编辑发布目标 · ${existingTarget.name}` : '新增发布目标',
    `<form id="target-form" class="fields">
      <div id="target-form-err"></div>
      <div class="form-row-3">
        <label>
          应用名 *
          <input type="text" id="tf-app" value="${esc(existingTarget?.app || '')}" placeholder="如 my-app" required>
        </label>
        <label>
          发布到环境 *
          <select id="tf-env">
            ${state.environments.map((e) => `<option value="${esc(e.id)}" ${defaultEnv === e.id ? 'selected' : ''}>${esc(e.label)}</option>`).join('')}
          </select>
        </label>
        <label>
          分类
          <select id="tf-category">
            ${['后端', '前端', '工具'].map((c) => `<option value="${c}" ${existingTarget?.category === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </label>
      </div>

      <div class="form-row">
        <label>
          本地仓库目录 *
          <input type="text" id="tf-projectDir" class="mono" value="${esc(existingTarget?.projectDir || '')}" placeholder="~/project/应用名" required>
        </label>
        <label>
          发布脚本路径 *
          <input type="text" id="tf-scriptPath" class="mono" value="${esc(existingTarget?.scriptPath || '')}" placeholder="仓库目录/scripts/deploy-环境.sh" required>
        </label>
      </div>

      <div class="form-row">
        <label>
          发布分支
          <select id="tf-expectedBranch">
            <option value="">不限制，发布时选择</option>
            ${existingTarget?.expectedBranch ? `<option value="${esc(existingTarget.expectedBranch)}" selected>${esc(existingTarget.expectedBranch)}</option>` : ''}
          </select>
        </label>
        <label>
          服务器怎么传给脚本
          <select id="tf-hostArgMode">
            <option value="none" ${existingTarget?.hostArgMode === 'none' ? 'selected' : ''}>不传（脚本里写死了服务器）</option>
            <option value="single-or-all" ${existingTarget?.hostArgMode === 'single-or-all' ? 'selected' : ''}>传一台的标识，全选时传 all</option>
            <option value="positional-list" ${existingTarget?.hostArgMode === 'positional-list' ? 'selected' : ''}>依次传入所选服务器的标识</option>
          </select>
        </label>
      </div>

      <div>
        <div class="field-title">目标服务器 *</div>
        <div id="tf-hosts" class="rows-editor"></div>
        <datalist id="tf-ssh-aliases">${state.sshHosts.map((h) => `<option value="${esc(h.alias)}">`).join('')}</datalist>
      </div>

      <div>
        <div class="field-title">发布选项 <span class="muted">（可选，勾选后把对应参数传给脚本）</span></div>
        <div id="tf-options" class="rows-editor"></div>
      </div>

      <div class="form-row">
        <label>
          本地产物类型
          <select id="tf-artifactType">
            ${['JAR', 'ZIP', 'Static Dir'].map((ty) => `<option value="${ty}" ${existingTarget?.artifact?.type === ty ? 'selected' : ''}>${ty}</option>`).join('')}
          </select>
        </label>
        <label>
          本地产物路径（可选）
          <input type="text" id="tf-artifactPath" class="mono" value="${esc(existingTarget?.artifact?.path || '')}" placeholder="~/project/应用名/build/app.jar">
        </label>
      </div>

      <label>
        说明（可选）
        <input type="text" id="tf-notes" value="${esc(existingTarget?.notes || '')}" placeholder="发布流程或注意事项">
      </label>

      <details class="advanced">
        <summary>更多设置（目标 ID、显示名称）</summary>
        <div class="form-row" style="margin-top:10px;">
          <label>
            目标 ID
            <input type="text" id="tf-id" class="mono" value="${esc(existingTarget?.id || '')}" placeholder="留空自动生成：应用名-环境" ${isEdit ? 'disabled' : ''}>
          </label>
          <label>
            显示名称
            <input type="text" id="tf-name" value="${esc(existingTarget?.name || '')}" placeholder="留空自动生成：应用名 (环境)">
          </label>
        </div>
      </details>

      <div class="dialog-actions">
        ${isEdit ? '<button type="button" id="tf-delete" class="danger spacer">删除目标</button>' : ''}
        <button type="button" id="tf-cancel">取消</button>
        <button type="submit" class="primary" id="tf-save">${isEdit ? '保存修改' : '创建目标'}</button>
      </div>
    </form>`
  );

  const errBox = $('#target-form-err');
  const projectDirInput = $('#tf-projectDir');
  const scriptPathInput = $('#tf-scriptPath');
  const branchSelect = $('#tf-expectedBranch');

  const readHosts = mountRowsEditor(
    $('#tf-hosts'),
    [
      { key: 'id', label: '标识', width: '0.8fr', mono: true, placeholder: 'web1' },
      { key: 'sshTarget', label: 'SSH 目标', width: '1fr', mono: true, placeholder: '同标识', list: 'tf-ssh-aliases' },
      { key: 'remoteDir', label: '远端目录', width: '1.6fr', mono: true, placeholder: '/data/app' },
      { key: 'defaultSelected', label: '默认勾选', width: '64px', check: true, checkedByDefault: true },
    ],
    existingTarget?.hosts?.length ? existingTarget.hosts : [{}],
    '添加服务器'
  );
  const readOptions = mountRowsEditor(
    $('#tf-options'),
    [
      { key: 'id', label: '标识', width: '0.8fr', mono: true, placeholder: 'skipBuild' },
      { key: 'flag', label: '脚本参数', width: '0.9fr', mono: true, placeholder: '--skip-build' },
      { key: 'label', label: '名称', width: '1fr', placeholder: '跳过构建' },
      { key: 'description', label: '说明', width: '1.4fr', placeholder: '可选' },
      { key: 'default', label: '默认勾选', width: '64px', check: true },
    ],
    existingTarget?.options || [],
    '添加选项'
  );

  // On create, derive the repository and script paths from app + environment until edited by hand.
  if (!isEdit) {
    const touched = new Set();
    // New repositories usually sit next to the existing ones.
    const sourceRoot = (state.targets[0]?.projectDir || '~/project/x').replace(/[\\/]+[^\\/]+[\\/]*$/, '');
    projectDirInput.addEventListener('input', () => touched.add('dir'));
    scriptPathInput.addEventListener('input', () => touched.add('script'));
    const derive = () => {
      const app = $('#tf-app').value.trim();
      if (!touched.has('dir')) projectDirInput.value = app ? `${sourceRoot}/${app}` : '';
      const dir = projectDirInput.value.trim().replace(/\/+$/, '');
      if (!touched.has('script')) {
        scriptPathInput.value = dir ? `${dir}/scripts/deploy-${$('#tf-env').value.replace(/_/g, '-')}.sh` : '';
      }
    };
    $('#tf-app').addEventListener('input', derive);
    $('#tf-app').addEventListener('change', () => loadBranchesForDir(projectDirInput.value));
    $('#tf-env').addEventListener('change', derive);
    projectDirInput.addEventListener('input', derive);
  }

  async function loadBranchesForDir(dir, preferredValue) {
    const selectedVal = preferredValue !== undefined ? preferredValue : branchSelect.value;
    const none = '<option value="">不限制，发布时选择</option>';
    if (!dir || !dir.trim()) {
      branchSelect.innerHTML = none;
      if (branchSelect._syncCustomSelect) branchSelect._syncCustomSelect();
      return;
    }
    try {
      const res = await api(`/api/git/branches?dir=${encodeURIComponent(dir.trim())}`);
      const branches = Array.isArray(res.branches) ? [...res.branches] : [];
      if (selectedVal && !branches.includes(selectedVal)) {
        branches.unshift(selectedVal);
      }
      branchSelect.innerHTML =
        none +
        branches
          .map((b) => {
            const label = res.current && b === res.current ? `${b}（当前）` : b;
            return `<option value="${esc(b)}" ${b === selectedVal ? 'selected' : ''}>只发布 ${esc(label)}</option>`;
          })
          .join('');
    } catch {
      branchSelect.innerHTML =
        none + (selectedVal ? `<option value="${esc(selectedVal)}" selected>只发布 ${esc(selectedVal)}</option>` : '');
    }
    if (branchSelect._syncCustomSelect) branchSelect._syncCustomSelect();
  }

  projectDirInput.addEventListener('change', () => loadBranchesForDir(projectDirInput.value));
  loadBranchesForDir(projectDirInput.value, existingTarget?.expectedBranch || '');

  $('#tf-cancel').onclick = () => $('#dialog').close();

  if (isEdit) {
    $('#tf-delete').onclick = async () => {
      if (!confirm(`确认删除发布目标「${existingTarget.name}」？（不会删除本地仓库或脚本文件）`)) return;
      try {
        await api(`/api/targets/${encodeURIComponent(existingTarget.id)}`, { method: 'DELETE' });
        $('#dialog').close();
        showMessage(`已删除发布目标：${existingTarget.name}`);
        await refreshAll();
      } catch (err) {
        errBox.innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
      }
    };
  }

  $('#target-form').onsubmit = async (e) => {
    e.preventDefault();
    const expectedBranch = branchSelect.value.trim();
    const hosts = readHosts().filter((h) => h.id);
    if (!hosts.length) {
      errBox.innerHTML = '<div class="notice bad-box" style="margin:0;">请至少填写一台目标服务器的标识</div>';
      errBox.scrollIntoView({ block: 'nearest' });
      return;
    }
    // Fields this form does not show (docPath, extraRepos, …) are kept as stored by the server.
    const payload = {
      id: $('#tf-id').value.trim(),
      app: $('#tf-app').value.trim(),
      name: $('#tf-name').value.trim(),
      category: $('#tf-category').value,
      env: $('#tf-env').value,
      projectDir: projectDirInput.value.trim(),
      scriptPath: scriptPathInput.value.trim(),
      expectedBranch: expectedBranch || '',
      strictBranch: Boolean(expectedBranch),
      hostArgMode: $('#tf-hostArgMode').value,
      hosts,
      artifact: $('#tf-artifactPath').value.trim()
        ? { type: $('#tf-artifactType').value, path: $('#tf-artifactPath').value.trim() }
        : null,
      options: readOptions().filter((o) => o.id && o.flag),
      notes: $('#tf-notes').value.trim(),
    };

    try {
      const { target } = isEdit
        ? await api(`/api/targets/${encodeURIComponent(existingTarget.id)}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/targets', { method: 'POST', body: JSON.stringify(payload) });
      showMessage(`${isEdit ? '已保存配置' : '已新增发布目标'}：${target?.name || payload.app}`);
      $('#dialog').close();
      await refreshAll();
    } catch (err) {
      errBox.innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
      errBox.scrollIntoView({ block: 'nearest' });
    }
  };
}

// ---------- Environment Manager Modal ----------

function openManageEnvsModal() {
  const renderEnvModalBody = () => {
    const listHtml = state.environments
      .map((env) => {
        const count = state.targets.filter((t) => t.env === env.id).length;
        return `<div class="env-row">
          <div>
            <strong>${esc(env.label)}</strong>
            <span class="tag mono">${esc(env.id)}</span>
            <span class="tag">${esc(env.platform)}</span>
            <small>${esc(env.description || '无描述')} · ${count} 个发布目标</small>
          </div>
          <div class="tag-row">
            <button type="button" data-env-switch="${esc(env.id)}">切换</button>
            <button type="button" class="danger" data-env-del="${esc(env.id)}" ${count > 0 ? 'disabled title="该环境下仍有发布目标"' : ''}>删除</button>
          </div>
        </div>`;
      })
      .join('');

    $('#dialog-body').innerHTML = `
      <div id="env-modal-err"></div>
      <div class="env-list">${listHtml || '<p class="empty">暂无环境</p>'}</div>
      <form id="env-add-form" class="fields" style="border-top:1px solid var(--line);padding-top:14px;">
        <h3 style="margin:0;font-size:15px;">新增环境</h3>
        <div class="form-row-3">
          <label>
            环境 ID *
            <input type="text" id="env-id" placeholder="如 prod / uat" required>
          </label>
          <label>
            显示名称 *
            <input type="text" id="env-label" placeholder="如 生产 · prod" required>
          </label>
          <label>
            目标平台
            <select id="env-platform">
              <option value="Linux">Linux</option>
              <option value="Windows">Windows</option>
            </select>
          </label>
        </div>
        <label>
          说明（可选）
          <input type="text" id="env-desc" placeholder="如 对应分支或服务器说明">
        </label>
        <div class="dialog-actions">
          <button type="submit" class="primary">添加环境</button>
        </div>
      </form>`;
    enhanceSelects($('#dialog-body'));

    $('#env-add-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/environments', {
          method: 'POST',
          body: JSON.stringify({
            id: $('#env-id').value.trim(),
            label: $('#env-label').value.trim(),
            platform: $('#env-platform').value,
            description: $('#env-desc').value.trim(),
          }),
        });
        await refreshAll(true);
        renderEnvModalBody();
      } catch (err) {
        $('#env-modal-err').innerHTML = `<div class="notice bad-box" style="margin:0 0 10px;">${esc(err.message)}</div>`;
      }
    };

    $('#dialog-body').querySelectorAll('[data-env-switch]').forEach((btn) => {
      btn.onclick = () => {
        setActiveEnv(btn.dataset.envSwitch);
        $('#dialog').close();
      };
    });

    $('#dialog-body').querySelectorAll('[data-env-del]').forEach((btn) => {
      btn.onclick = async () => {
        const envId = btn.dataset.envDel;
        if (!confirm(`确认删除环境「${envId}」？`)) return;
        try {
          await api(`/api/environments/${encodeURIComponent(envId)}`, { method: 'DELETE' });
          await refreshAll(true);
          renderEnvModalBody();
        } catch (err) {
          $('#env-modal-err').innerHTML = `<div class="notice bad-box" style="margin:0 0 10px;">${esc(err.message)}</div>`;
        }
      };
    });
  };

  openDialog('环境管理', '');
  renderEnvModalBody();
}

// ---------- SSH Management Modals ----------

function openGenerateKeyModal() {
  openDialog(
    '生成本机 SSH 密钥 (ed25519)',
    `<form id="gen-key-form" class="fields">
      <div id="gen-key-err"></div>
      <div class="form-row">
        <label>
          密钥文件名 *
          <input type="text" id="gk-name" class="mono" value="id_ed25519" required>
        </label>
        <label>
          注释（可选）
          <input type="text" id="gk-comment" placeholder="如 me@macbook">
        </label>
      </div>
      <p class="muted" style="font-size:13px;">将生成无口令的 ed25519 密钥对保存到 ~/.ssh/，不会覆盖已有同名密钥。</p>
      <div class="dialog-actions">
        <button type="button" id="gk-cancel">取消</button>
        <button type="submit" class="primary" id="gk-submit">生成密钥</button>
      </div>
    </form>`
  );

  $('#gk-cancel').onclick = () => $('#dialog').close();
  $('#gen-key-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#gk-submit');
    btn.disabled = true;
    btn.textContent = '生成中…';
    try {
      const res = await api('/api/ssh/keys', {
        method: 'POST',
        body: JSON.stringify({
          name: $('#gk-name').value.trim(),
          comment: $('#gk-comment').value.trim(),
        }),
      });
      $('#dialog').close();
      showMessage(`已生成 SSH 公钥：${res.key?.pubPath || ''}`);
      await refreshAll();
    } catch (err) {
      $('#gen-key-err').innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
      btn.disabled = false;
      btn.textContent = '生成密钥';
    }
  };
}

function openSshHostFormModal(existingHost = null) {
  const isEdit = Boolean(existingHost);
  const keyOptions = [
    '<option value="">默认密钥（不指定）</option>',
    ...state.sshKeys.map(
      (k) =>
        `<option value="${esc(k.privateKeyPath)}" ${existingHost?.identityFile === k.privateKeyPath ? 'selected' : ''}>${esc(k.privateKeyPath)}</option>`
    ),
  ];
  if (
    existingHost?.identityFile &&
    !state.sshKeys.some((k) => k.privateKeyPath === existingHost.identityFile)
  ) {
    keyOptions.push(
      `<option value="${esc(existingHost.identityFile)}" selected>${esc(existingHost.identityFile)}</option>`
    );
  }

  openDialog(
    isEdit ? `编辑 SSH 别名 · ${existingHost.alias}` : '新增 SSH 别名 (~/.ssh/config)',
    `<form id="ssh-host-form" class="fields">
      <div id="shf-err"></div>
      <div class="form-row">
        <label>
          Host 别名 *
          <input type="text" id="shf-alias" class="mono" value="${esc(existingHost?.alias || '')}" placeholder="如 web1 / test-win" ${isEdit ? 'disabled' : ''} required>
        </label>
        <label>
          服务器地址 (HostName) *
          <input type="text" id="shf-host" class="mono" value="${esc(existingHost?.hostName || '')}" placeholder="如 192.168.1.10" required>
        </label>
      </div>
      <div class="form-row-3">
        <label>
          登录用户 (User)
          <input type="text" id="shf-user" class="mono" value="${esc(existingHost?.user || 'root')}" placeholder="如 root / Administrator">
        </label>
        <label>
          端口 (Port)
          <input type="number" id="shf-port" class="mono" value="${esc(existingHost?.port || 22)}" min="1" max="65535">
        </label>
        <label>
          跳板机 (ProxyJump)
          <input type="text" id="shf-jump" class="mono" value="${esc(existingHost?.proxyJump || '')}" placeholder="可选">
        </label>
      </div>
      <label>
        指定私钥 (IdentityFile)
        <select id="shf-key">${keyOptions.join('')}</select>
      </label>
      <div class="dialog-actions">
        ${isEdit ? '<button type="button" id="shf-del" class="danger spacer">删除别名</button>' : ''}
        <button type="button" id="shf-cancel">取消</button>
        <button type="submit" class="primary" id="shf-save">${isEdit ? '保存修改' : '保存配置'}</button>
      </div>
    </form>`
  );

  $('#shf-cancel').onclick = () => $('#dialog').close();
  if (isEdit) {
    $('#shf-del').onclick = async () => {
      if (!confirm(`确认从 ~/.ssh/config 中删除 Host ${existingHost.alias}？`)) return;
      try {
        await api(`/api/ssh/hosts/${encodeURIComponent(existingHost.alias)}`, { method: 'DELETE' });
        $('#dialog').close();
        showMessage(`已删除 SSH 别名：${existingHost.alias}`);
        await refreshAll();
      } catch (err) {
        $('#shf-err').innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
      }
    };
  }

  $('#ssh-host-form').onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      alias: $('#shf-alias').value.trim(),
      hostName: $('#shf-host').value.trim(),
      user: $('#shf-user').value.trim(),
      port: Number($('#shf-port').value || 22),
      proxyJump: $('#shf-jump').value.trim(),
      identityFile: $('#shf-key').value.trim(),
    };
    try {
      if (isEdit) {
        await api(`/api/ssh/hosts/${encodeURIComponent(existingHost.alias)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await api('/api/ssh/hosts', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      $('#dialog').close();
      showMessage(`已保存 SSH 别名：${payload.alias}`);
      await refreshAll();
    } catch (err) {
      $('#shf-err').innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
    }
  };
}

function openInstallKeyModal(prefillAlias = '') {
  const preset = state.sshHosts.find((h) => h.alias === prefillAlias) || null;
  if (!state.sshKeys.length) {
    showMessage('本机 ~/.ssh/ 下尚未找到公钥，请先点击「+ 生成 ed25519 密钥」。', 'warn-box');
    return;
  }

  openDialog(
    preset ? `推送公钥并配置免密 · ${preset.alias}` : '一键配置服务器 SSH 免密登录',
    `<form id="install-key-form" class="fields">
      <div id="ik-status"></div>
      <div class="form-row">
        <label>
          Host 别名（写入 ~/.ssh/config）
          <input type="text" id="ik-alias" class="mono" value="${esc(preset?.alias || '')}" placeholder="如 test-win 或 hl3">
        </label>
        <label>
          服务器地址 (HostName) *
          <input type="text" id="ik-host" class="mono" value="${esc(preset?.hostName || '')}" placeholder="如 192.168.1.10" required>
        </label>
      </div>
      <div class="form-row-3">
        <label>
          登录用户 (User) *
          <input type="text" id="ik-user" class="mono" value="${esc(preset?.user || 'root')}" required>
        </label>
        <label>
          端口 (Port)
          <input type="number" id="ik-port" class="mono" value="${esc(preset?.port || 22)}" min="1" max="65535">
        </label>
        <label>
          服务器系统
          <select id="ik-platform">
            <option value="Linux">Linux</option>
            <option value="Windows-user">Windows（普通用户）</option>
            <option value="Windows-admin">Windows（管理员组）</option>
          </select>
        </label>
      </div>
      <div class="form-row">
        <label>
          使用本机公钥
          <select id="ik-pubkey">
            ${state.sshKeys
              .map((k) => `<option value="${esc(k.pubPath)}">${esc(k.pubPath)} (${esc(k.type)})</option>`)
              .join('')}
          </select>
        </label>
        <label>
          本次登录密码 *
          <input type="password" id="ik-password" autocomplete="off" placeholder="仅用于本次推送公钥，不保存" required>
        </label>
      </div>
      <label class="check-item" style="font-weight:400;">
        <input type="checkbox" id="ik-save-config" checked>
        <span>同时写入/更新 <code>~/.ssh/config</code> 别名并绑定此密钥</span>
      </label>
      <details>
        <summary style="cursor:pointer;color:var(--green);font-size:13px;">不想在界面输入密码？查看手动终端命令</summary>
        <pre class="log" id="ik-manual-cmd" style="margin-top:8px;max-height:140px;"></pre>
      </details>
      <div class="dialog-actions">
        <button type="button" id="ik-cancel">取消</button>
        <button type="submit" class="primary" id="ik-submit">推送公钥并验证免密</button>
      </div>
    </form>`
  );

  const updateManualCmd = () => {
    const host = $('#ik-host').value.trim() || '<服务器IP>';
    const user = $('#ik-user').value.trim() || 'root';
    const port = $('#ik-port').value.trim() || '22';
    const pub = $('#ik-pubkey').value || '~/.ssh/id_ed25519.pub';
    const plat = $('#ik-platform').value;
    const portFlag = port !== '22' ? `-p ${port} ` : '';
    if (plat === 'Linux') {
      $('#ik-manual-cmd').textContent = `ssh-copy-id -i ${pub} ${portFlag}${user}@${host}`;
    } else if (plat === 'Windows-admin') {
      $('#ik-manual-cmd').textContent = `cat ${pub} | ssh ${portFlag}${user}@${host} "powershell -Command \\"Add-Content -Path C:\\ProgramData\\ssh\\administrators_authorized_keys -Value ([Console]::In.ReadToEnd().Trim()); icacls C:\\ProgramData\\ssh\\administrators_authorized_keys /inheritance:r /grant Administrators:F /grant SYSTEM:F\\""`;
    } else {
      $('#ik-manual-cmd').textContent = `cat ${pub} | ssh ${portFlag}${user}@${host} "powershell -Command \\"mkdir -Force ~/.ssh; Add-Content -Path ~/.ssh/authorized_keys -Value ([Console]::In.ReadToEnd().Trim())\\""`;
    }
  };

  ['#ik-host', '#ik-user', '#ik-port', '#ik-pubkey', '#ik-platform'].forEach((s) => {
    $(s).addEventListener('input', updateManualCmd);
    $(s).addEventListener('change', updateManualCmd);
  });
  updateManualCmd();

  $('#ik-cancel').onclick = () => $('#dialog').close();
  $('#install-key-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#ik-submit');
    const statusEl = $('#ik-status');
    btn.disabled = true;
    btn.textContent = '正在推送公钥并验证…';
    statusEl.innerHTML = '<div class="notice" style="margin:0;">正在连接服务器写入公钥，请稍候…</div>';

    const platVal = $('#ik-platform').value;
    const platform = platVal.startsWith('Windows') ? 'Windows' : 'Linux';
    const isAdmin = platVal === 'Windows-admin';

    try {
      const res = await api('/api/ssh/install-key', {
        method: 'POST',
        body: JSON.stringify({
          alias: $('#ik-alias').value.trim(),
          hostName: $('#ik-host').value.trim(),
          user: $('#ik-user').value.trim(),
          port: Number($('#ik-port').value || 22),
          platform,
          isAdmin,
          pubKeyPath: $('#ik-pubkey').value,
          password: $('#ik-password').value,
          saveConfig: $('#ik-save-config').checked,
        }),
      });
      $('#ik-password').value = '';
      if (res.verify?.ok) {
        statusEl.innerHTML = `<div class="notice" style="margin:0;">公钥写入成功，免密登录验证通过（${res.verify.latencyMs}ms）！</div>`;
        showMessage('SSH 免密配置成功并已验证通过。');
      } else {
        statusEl.innerHTML = `<div class="notice warn-box" style="margin:0;">公钥已写入，但自动免密验证未通过：${esc(res.verify?.error || '请检查服务端 sshd_config')}</div>`;
      }
      await refreshAll(true);
    } catch (err) {
      statusEl.innerHTML = `<div class="notice bad-box" style="margin:0;">${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = '推送公钥并验证免密';
    }
  };
}

async function testSshHostRow(alias) {
  state.sshTestResults[alias] = { loading: true };
  render();
  try {
    const { result } = await api(`/api/ssh/hosts/${encodeURIComponent(alias)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    state.sshTestResults[alias] = result;
  } catch (err) {
    state.sshTestResults[alias] = { ok: false, error: err.message };
  }
  render();
}

// ---------- SSH Check Modal ----------

async function openSshModal(targetId) {
  const target = state.targets.find((t) => t.id === targetId);
  openDialog(
    `SSH 连通性测试 · ${target?.name || targetId}`,
    '<p class="muted">正在使用本机 SSH 免密配置探测目标服务器，请稍候…</p>'
  );
  try {
    const data = await api(`/api/targets/${encodeURIComponent(targetId)}/check-ssh`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const rows = (data.results || []).map(
      (r) => `<tr>
        <td><strong>${esc(r.label)}</strong><small class="mono">${esc(r.sshTarget)}</small></td>
        <td class="mono">${esc(r.remoteDir)}</td>
        <td>${r.ok ? '<span class="tag good">连通</span>' : '<span class="tag bad">失败</span>'}</td>
        <td class="mono">${r.latencyMs}ms</td>
        <td class="mono">${esc(r.ok ? 'ok' : r.error)}</td>
      </tr>`
    );
    $('#dialog-body').innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>服务器</th><th>远端目录</th><th>结果</th><th>耗时</th><th>详情</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>`;
  } catch (err) {
    $('#dialog-body').innerHTML = `<div class="notice bad-box">探测失败：${esc(err.message)}</div>`;
  }
}

// ---------- Global Event Wiring ----------

document.addEventListener('click', (e) => {
  const dropdown = $('#env-dropdown');
  if (dropdown && !dropdown.contains(e.target)) {
    closeEnvMenu();
  }
  if (openCustomMenu && !openCustomMenu.menu.contains(e.target) && !openCustomMenu.trigger.contains(e.target)) {
    // A click on the trigger's <label> is forwarded to the trigger, which toggles the menu itself.
    const label = e.target.closest('label');
    if (!label || !label.contains(openCustomMenu.trigger)) closeCustomSelect();
  }

  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'env-trigger') {
    toggleEnvMenu();
    return;
  }
  if (btn.dataset.envPick !== undefined) {
    setActiveEnv(btn.dataset.envPick);
    closeEnvMenu();
    return;
  }
  const { page, env, action, id } = btn.dataset;
  if (page) {
    state.page = page;
    render();
    if (page === 'branches' && !state.reposLoading) loadRepos();
    return;
  }
  if (env !== undefined) {
    setActiveEnv(env);
    return;
  }
  if (action === 'repo-fetch') { repoFetch(id); return; }
  if (action === 'repo-update') { repoUpdate(id); return; }
  if (action === 'repo-switch') { openSwitchBranchModal(id); return; }
  if (action === 'repo-reload') { loadRepos(); return; }
  if (action === 'repo-fetch-all') { repoFetchAll(); return; }
  if (action === 'toggle-detail') {
    if (!state.expanded.delete(id)) state.expanded.add(id);
    render();
    return;
  }
  if (action === 'add-target') { openTargetFormModal(null); return; }
  if (action === 'rerun') {
    const r = state.runs.find((item) => item.id === id);
    if (r) {
      openReleaseModal({
        targetId: r.targetId,
        preset: { hosts: r.hosts || [], options: (r.options || []).map((o) => o.id) },
      });
    }
    return;
  }
  if (action === 'open-release') openReleaseModal({ targetId: id, app: btn.dataset.app });
  else if (action === 'view-run') openRunModal(id);
  else if (action === 'edit-script') openScriptEditorModal(id);
  else if (action === 'edit-target') {
    const t = state.targets.find((item) => item.id === id);
    if (t) openTargetFormModal(t);
  } else if (action === 'check-ssh') openSshModal(id);
  else if (action === 'gen-ssh-key') openGenerateKeyModal();
  else if (action === 'copy-pubkey') {
    const k = state.sshKeys.find((item) => item.name === id);
    if (k) {
      navigator.clipboard.writeText(k.content).then(
        () => showMessage(`已复制公钥：${k.pubPath}`),
        () => showMessage('复制失败，请检查剪贴板权限', 'bad-box')
      );
    }
  } else if (action === 'add-ssh-host') openSshHostFormModal(null);
  else if (action === 'edit-ssh-host') {
    const h = state.sshHosts.find((item) => item.alias === id);
    if (h) openSshHostFormModal(h);
  } else if (action === 'test-ssh-host') testSshHostRow(id);
  else if (action === 'push-ssh-key') openInstallKeyModal(id || '');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeEnvMenu();
    closeCustomSelect();
  }
});

window.addEventListener('resize', closeCustomSelect);

document.addEventListener('change', (e) => {
  if (e.target.id === 'show-other-repos') {
    state.showOtherRepos = e.target.checked;
    localStorage.setItem('duzhou-other-repos-v1', state.showOtherRepos ? '1' : '0');
    render();
  } else if (e.target.id === 'history-target-filter') {
    state.historyTargetFilter = e.target.value;
    render();
  } else if (e.target.id === 'history-status-filter') {
    state.historyStatusFilter = e.target.value;
    render();
  }
});

$('#manage-envs-btn').onclick = () => openManageEnvsModal();
$('#refresh-btn').onclick = () => {
  showMessage('');
  refreshAll();
  if (state.page === 'branches') loadRepos();
};

$('#close').onclick = () => {
  closeStream();
  closeCustomSelect();
  $('#dialog').close();
};

$('#dialog').addEventListener('close', () => {
  closeStream();
  closeCustomSelect();
});

// Keep run status current without a manual refresh: a cheap poll that triggers a full reload only
// when the set of running releases changes (one finished, or one was started elsewhere).
function menuOpen() {
  return Boolean(openCustomMenu) || !$('#env-menu').hidden;
}

async function pollRuns() {
  if (document.hidden || state.loading || menuOpen()) return;
  try {
    const res = await api('/api/runs?limit=1');
    const ids = (list) => list.map((r) => r.id).sort().join(',');
    if (ids(res.activeRuns || []) !== ids(state.activeRuns)) await refreshAll(true);
  } catch {
    // The service may be restarting; the next tick retries.
  }
}

setInterval(pollRuns, 4000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !state.loading && !menuOpen()) refreshAll(true);
});

refreshAll();
