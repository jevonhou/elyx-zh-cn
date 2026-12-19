const $ = id => document.getElementById(id);
const session = document.querySelector('meta[name="elyx-zh-token"]').content;
const titlebar = $('titlebar');
const viewport = document.querySelector('main');
const paths = { source: '', dest: '' };
const stages = {
  apply: ['准备独立副本', '校验签名与汉化规则', '备份原版并汉化', '校验并签名副本', '保存中文副本'],
  restore: ['校验副本与原版快照', '恢复快照并校验签名', '保存英文副本'],
  verify: ['检查签名与汉化规则', '整理检查结果'],
  recover: ['检查并修复上次操作', '整理修复结果'],
};

let state = null;
let reading = false;
let action = '';
let job = null;
let followUp;
let feedback = '';
let editing = '';
let pendingRestore = null;

function log(text, error = false) {
  if (!text) return;
  const item = document.createElement('li');
  item.textContent = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}`;
  item.toggleAttribute('data-error', error);
  const list = $('logList');
  list.append(item);
  if (list.childElementCount > 200) list.firstChild.remove();
  list.scrollTop = list.scrollHeight;
  $('emptyLog').hidden = true;
  $('clearLogBtn').hidden = $('logs').hidden;
}

async function request(endpoint, body) {
  const headers = { 'X-Elyx-Token': session };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/' + endpoint, {
    headers,
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function status(id, text, tone = '') {
  $(id).textContent = text;
  $(id).dataset.tone = tone;
}

function describe({ capabilities: cap }) {
  return [
    cap.headline,
    cap.primaryAction.label,
    cap.primaryAction.command,
    cap.primaryAction.hint || cap.primaryAction.disabledReason || '',
    cap.primaryAction.enabled,
  ];
}

function renderSummary() {
  if (!state) {
    const label = reading ? '检测中' : '未确认';
    status('sourceStatus', label);
    status('managedStatus', label);
    $('subtitle').textContent = reading ? '简体中文' : '无法读取版本信息';
    for (const id of ['sourceMeta', 'managedMeta', 'catalogSummary']) $(id).textContent = label;
    return reading ? ['正在检测 Elyx 状态', '正在检测…', 'refresh', '', false]
      : ['暂时无法确认 Elyx 状态', '重新检测', 'refresh', '请稍后重试，详情见运行日志。', true];
  }

  const { sourceApp: src, managed: copy, catalog, capabilities: cap } = state;
  const version = copy.liveState === 'ok' ? copy.sourceVersion : src.version;
  $('subtitle').textContent = version ? `Elyx ${version} · 简体中文` : '未检测到 Elyx 版本';
  if (cap?.sourceRunningConflict) status('sourceStatus', '运行中', 'warn');
  else if (src.compatible) status('sourceStatus', '签名正常', 'ok');
  else status('sourceStatus', !src.exists ? '未找到' : !src.version ? '检查失败'
    : src.signatureOk ? '不兼容' : '签名异常', 'warn');

  const labels = {
    none: ['尚未生成'],
    ok: [copy.running ? '运行中' : '已就绪', 'ok'],
    modified: ['已被修改', 'warn'],
    missing: ['未找到', 'warn'],
  };
  if (copy.incompleteTransactions.length) status('managedStatus', '待修复', 'warn');
  else if (copy.destinationOccupiedByUnmanaged) status('managedStatus', '位置被占用', 'warn');
  else if (copy.destinationBlockedReason) status('managedStatus', '位置不可用', 'warn');
  else status('managedStatus', ...labels[copy.liveState]);

  $('sourceMeta').textContent = [src.version, src.arch, src.signatureOk ? '签名正常' : ''].filter(Boolean).join(' · ') || '暂无信息';
  $('managedMeta').textContent = copy.appliedAt
    ? new Date(copy.appliedAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }) : '暂无记录';
  const count = n => n.toLocaleString('zh-CN');
  $('catalogSummary').textContent = `${count(catalog.messageCount)} 条语义 · ${count(catalog.editCount)} 处界面`;
  return describe(state);
}

function renderProgress() {
  const busy = Boolean(action || job);
  $('primarySlot').classList.toggle('busy', busy);
  $('progress').hidden = !busy;
  $('primaryBtn').setAttribute('aria-hidden', String(busy));
  if (!busy) return;
  $('phase').textContent = stages[job?.action]?.[job?.step - 1] || action || '正在处理…';
  const track = $('track');
  if (job?.totalSteps) {
    const percent = Math.min(100, Math.round(100 * job.step / job.totalSteps));
    track.setAttribute('aria-valuenow', String(percent));
    $('fill').style.setProperty('--progress', String(percent / 100));
  } else {
    track.removeAttribute('aria-valuenow');
    $('fill').style.setProperty('--progress', '0.35');
  }
}

function render() {
  const [title, label, command, hint, primaryEnabled = true] = renderSummary();
  const src = state?.sourceApp;
  const copy = state?.managed;
  const cap = state?.capabilities;
  const busy = Boolean(action || job);
  const locked = busy || reading;
  const ready = copy?.liveState === 'ok';
  const canFind = Boolean(cap?.canReveal);
  const repairing = command === 'recover';
  $('headline').textContent = title;
  $('sourceNotice').hidden = !cap?.sourceRunningConflict;
  $('quitSourceBtn').disabled = locked || !cap?.sourceRunningConflict;
  $('refreshBtn').disabled = locked;
  $('refreshBtn').setAttribute('aria-busy', String(reading));
  $('primaryBtn').textContent = label;
  $('primaryBtn').dataset.action = command;
  $('primaryBtn').disabled = locked || !primaryEnabled;
  $('secondaryRow').hidden = busy || (!cap?.canQuitManaged && (!canFind || repairing));
  $('secondaryBtn').textContent = cap?.canQuitManaged ? '退出中文版' : '更新汉化';
  $('secondaryBtn').hidden = !cap?.canQuitManaged && (!ready || !cap?.canApply || repairing);
  $('secondaryBtn').disabled = locked || $('secondaryBtn').hidden;
  $('more').hidden = !canFind || repairing;
  $('moreBtn').disabled = locked || $('more').hidden;
  $('revealBtn').disabled = locked || !canFind;
  $('restoreBtn').hidden = !ready;
  $('restoreBtn').disabled = locked || !cap?.canRestore;
  $('restoreBtn').title = copy?.running ? '请先退出中文版' : '';
  $('confirmRestoreBtn').disabled = $('restoreBtn').disabled || repairing;
  $('verifyBtn').disabled = locked || !cap?.canVerify;
  $('checkBtn').disabled = locked || !state;
  for (const id of ['browseSourceBtn', 'browseDestBtn', 'pathInput', 'saveBtn']) $(id).disabled = locked;
  $('feedback').textContent = busy ? '' : (state && feedback) || hint || '';
  renderProgress();
}

function setExpanded(id, open) {
  $(id).setAttribute('aria-expanded', String(open));
}

function showMenu(open) {
  setExpanded('moreBtn', open);
  $('options').hidden = !open;
  if (open) $('revealBtn').focus({ preventScroll: true });
}

function confirmRestore(open) {
  showMenu(false);
  if (open) {
    const dest = state?.managed?.destinationAppPath?.trim();
    const txId = state?.managed?.lastTransactionId?.trim();
    if (!dest || !txId) {
      pendingRestore = null;
      feedback = '当前缺少受管副本快照信息，请刷新后重试。';
      render();
      return;
    }
    pendingRestore = { destinationAppPath: dest, expectedTransactionId: txId };
  } else {
    pendingRestore = null;
  }
  $('primarySlot').hidden = open;
  $('secondaryRow').hidden = open;
  $('restoreConfirm').hidden = !open;
  $('feedback').hidden = open;
  if (open) $('cancelRestoreBtn').focus();
}

function showPath(kind) {
  const button = $(kind + 'Path');
  const path = paths[kind];
  const compact = path.replace(/^\/Users\/[^/]+\//, '~/');
  const short = compact.length > 28 ? '…/' + compact.split('/').slice(-2).join('/') : compact;
  const expanded = button.getAttribute('aria-expanded') === 'true';
  button.textContent = (expanded ? path : short) || '默认位置';
  button.setAttribute('aria-label', `${kind === 'source' ? '原版' : '副本'}位置，${button.textContent}，点击${expanded ? '收起' : '查看完整路径'}`);
  button.title = path;
}

let pendingRefresh = null;

async function refresh(message = '', checkOnly = false) {
  if (reading) {
    pendingRefresh = {
      message: message || pendingRefresh?.message || '',
      checkOnly: Boolean(checkOnly || pendingRefresh?.checkOnly),
    };
    return;
  }
  clearTimeout(followUp);
  reading = true;
  feedback = '';
  confirmRestore(false);
  render();
  const params = new URLSearchParams();
  if (paths.source) params.set('app', paths.source);
  if (paths.dest) params.set('out', paths.dest);
  try {
    const next = await request('state?' + params);
    const { sourceApp: src, managed: copy } = next;
    if (!src?.path || !['ok', 'none', 'missing', 'modified'].includes(copy?.liveState)
      || !Number.isInteger(next.catalog?.messageCount) || !Number.isInteger(next.catalog?.editCount)) {
      throw new Error('状态数据不完整');
    }
    const incomplete = copy.incompleteTransactions.length;
    paths.source = src.path;
    if (!paths.dest || copy.liveState !== 'missing') paths.dest = copy.destinationAppPath;
    showPath('source');
    showPath('dest');
    if (!src.compatible && src.compatibilityMessage !== state?.sourceApp.compatibilityMessage) {
      log(src.compatibilityMessage, true);
    }
    if (['modified', 'missing'].includes(copy.liveState) && copy.detail !== state?.managed.detail) {
      log(copy.detail, true);
    }
    state = next;
    job = next.activeJob;
    feedback = checkOnly ? (incomplete ? `发现 ${incomplete} 项未完成的操作` : '没有未完成的操作') : message;
    if (checkOnly) log(feedback);
    if (job) followUp = setTimeout(() => refresh(), 2000);
  } catch (err) {
    state = null;
    job = null;
    log(`读取状态失败：${err.message}`, true);
  } finally {
    action = '';
    reading = false;
    render();
    if (pendingRefresh) {
      const queued = pendingRefresh;
      pendingRefresh = null;
      void refresh(queued.message, queued.checkOnly);
    }
  }
}

function showOverview() {
  viewport.scrollTo({ top: 0, behavior: 'instant' });
}

function summarize(command, result) {
  if (command === 'verify') {
    for (const error of result.errors ?? []) log(error, true);
    return result.ok ? `兼容性检查通过，可汉化 ${result.totalEdits} 处界面。` : '兼容性检查未通过';
  }
  if (command === 'recover') {
    for (const line of result.logs ?? []) log(line);
    if (result.allResolved === false) {
      return `仍有 ${result.remainingIncompleteCount ?? 1} 项未完成操作需人工检查，详情见运行日志。`;
    }
    return '未完成操作已全部清理完成。';
  }
  if (command === 'restore') return '副本已恢复为英文版，请另选位置生成中文版。';
  if (command === 'apply') log(`已汉化 ${result.modifiedFiles.length} 个文件中的 ${result.totalEdits} 处界面`);
  return '';
}

async function run(command, label, body = {}) {
  if (reading || action || job || !state) return;
  clearTimeout(followUp);
  action = '正在' + label;
  confirmRestore(false);
  render();
  showOverview();
  log('开始' + label);
  let message = '';
  try {
    const { result } = await request(command, body);
    if (command === 'quit-app' || command === 'open-app') {
      await new Promise(resolve => setTimeout(resolve, 800));
    }
    message = summarize(command, result);
    log(message || label + '完成');
    if (command === 'verify' && !result.ok) message += '，详情见运行日志。';
  } catch (err) {
    log(`${label}失败：${err.message}`, true);
    message = label + '失败，详情见运行日志。';
  } finally {
    action = '正在确认最新状态';
    job = null;
    await refresh(message);
  }
}

function apply(label) {
  return run('apply', label, { appPath: paths.source, destinationAppPath: paths.dest });
}

function quit(target) {
  const sourcePathToQuit = target === 'source'
    ? (state?.capabilities?.sourceRunningToQuitPath || paths.source)
    : paths.source;
  return run('quit-app', target === 'source' ? '退出原版' : '退出中文版', { target, appPath: sourcePathToQuit });
}

$('refreshBtn').onclick = () => {
  showOverview();
  refresh();
};
$('primaryBtn').onclick = () => {
  const { action: command } = $('primaryBtn').dataset;
  const label = $('primaryBtn').textContent;
  if (command === 'refresh') return refresh();
  if (command === 'choose-dest') {
    if ($('drawer').inert) $('advancedBtn').click();
    $('browseDestBtn').click();
    return;
  }
  if (command === 'apply') return apply(label);
  if (command === 'open-app') return run(command, label, { appPath: paths.source });
  return run(command, label);
};
$('quitSourceBtn').onclick = () => quit('source');
$('secondaryBtn').onclick = () => state.capabilities.canQuitManaged ? quit('managed') : apply('更新汉化');
$('moreBtn').onclick = () => showMenu($('options').hidden);
$('revealBtn').onclick = () => run('reveal', '在 Finder 中显示');
$('restoreBtn').onclick = () => confirmRestore(true);
$('cancelRestoreBtn').onclick = () => {
  confirmRestore(false);
  $('moreBtn').focus();
};
$('confirmRestoreBtn').onclick = () => {
  if (!pendingRestore?.destinationAppPath || !pendingRestore?.expectedTransactionId) {
    confirmRestore(false);
    feedback = '确认快照已失效，请重新点击恢复原版。';
    render();
    return;
  }
  const payload = { ...pendingRestore };
  return run('restore', '恢复原版', payload);
};
$('verifyBtn').onclick = () => run('verify', '检查汉化兼容性', { appPath: paths.source });
$('checkBtn').onclick = () => {
  showOverview();
  refresh('', true);
};

document.addEventListener('click', event => {
  if (!$('more').contains(event.target)) showMenu(false);
});
$('more').addEventListener('focusout', event => {
  if (event.relatedTarget && !$('more').contains(event.relatedTarget)) showMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('options').hidden) {
    showMenu(false);
    $('moreBtn').focus();
  } else if (!$('restoreConfirm').hidden) $('cancelRestoreBtn').click();
  else if (editing) $('cancelEditBtn').click();
});

function syncTitlebar() {
  titlebar.classList.toggle('scrolled', viewport.scrollTop > 4);
}

function revealSettings(toBottom = false) {
  requestAnimationFrame(() => {
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    if (toBottom) {
      viewport.scrollTo({ top: viewport.scrollHeight, behavior });
      return;
    }
    const targetTop = Math.max(0, $('advancedSection').offsetTop + 1);
    viewport.scrollTo({ top: targetTop, behavior });
  });
}

viewport.addEventListener('scroll', syncTitlebar, { passive: true });

$('advancedBtn').onclick = () => {
  const open = $('drawer').inert;
  $('drawer').inert = !open;
  setExpanded('advancedBtn', open);
  if (open && matchMedia('(prefers-reduced-motion: reduce)').matches) revealSettings(false);
  if (!open) viewport.scrollTo({
    top: 0,
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
  });
};
$('drawer').addEventListener('transitionend', event => {
  if (event.propertyName === 'grid-template-rows' && !$('drawer').inert) revealSettings(false);
});
$('logBtn').onclick = () => {
  const open = $('logs').hidden;
  setExpanded('logBtn', open);
  $('logs').hidden = !open;
  $('clearLogBtn').hidden = !open || !$('logList').childElementCount;
  if (open) {
    $('logList').scrollTop = $('logList').scrollHeight;
    revealSettings(true);
  }
};
$('clearLogBtn').onclick = () => {
  $('logList').replaceChildren();
  $('clearLogBtn').hidden = true;
  $('emptyLog').hidden = false;
  $('logBtn').focus();
};

function selectPath(kind, value) {
  if (reading || action || job) return;
  if (value && !value.startsWith('/') && value !== '~' && !value.startsWith('~/')) {
    feedback = '请输入以 / 或 ~/ 开头的完整路径。';
    render();
    return;
  }
  if (kind === 'dest' && value && !value.endsWith('.app')) value = value.replace(/\/$/, '') + '/Elyx-zh.app';
  paths[kind] = value;
  showPath(kind);
  $('pathEditor').hidden = true;
  editing = '';
  showOverview();
  refresh();
}

for (const kind of ['source', 'dest']) {
  const source = kind === 'source';
  const browse = $(source ? 'browseSourceBtn' : 'browseDestBtn');
  const path = $(kind + 'Path');
  path.onclick = () => {
    setExpanded(path.id, path.getAttribute('aria-expanded') !== 'true');
    showPath(kind);
  };
  browse.onclick = () => {
    if (!source && state?.capabilities && !state.capabilities.canChangeDestination) {
      feedback = '已有受管副本，请先处理现有副本再更改位置。';
      render();
      showOverview();
      return;
    }
    editing = kind;
    $('pathLabel').textContent = source ? '官方原版路径' : '中文副本路径';
    $('pathInput').value = paths[kind];
    $('pathEditor').hidden = false;
    $('pathInput').focus();
    $('pathInput').select();
    revealSettings(false);
  };
}
$('cancelEditBtn').onclick = () => {
  $('pathEditor').hidden = true;
  editing = '';
};
$('pathEditor').onsubmit = event => {
  event.preventDefault();
  selectPath(editing, $('pathInput').value.trim());
};

const events = new EventSource('/api/events?token=' + encodeURIComponent(session));
events.addEventListener('progress', event => {
  let update;
  try {
    update = JSON.parse(event.data);
  } catch (err) {
    log(err.message, true);
    return;
  }
  if (update.status === 'running') {
    log(update.label + (update.detail ? `（${update.detail}）` : ''));
    if (!state) return;
    job = update;
    confirmRestore(false);
    render();
    if (!action && !reading) {
      clearTimeout(followUp);
      followUp = setTimeout(() => refresh(), 2000);
    }
  } else if (!action && job?.jobId === update.jobId) {
    job = null;
    if (update.error) log(update.error, true);
    refresh(update.error ? '操作失败，详情见运行日志。' : '');
  }
});

refresh();
