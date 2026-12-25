// ui.js: everything the page shows. The uploader and the risk loop call these functions;
// nothing here changes what is uploaded or recorded.

const API = 'http://localhost:8000';
const SPARK_POINTS = 60;
const HEALTH_MS = 5000;
const STATES = ['idle', 'warming', 'on_track', 'at_risk', 'lost', 'unreachable'];
const PART_ORDER = ['head', 'priority', 'tail'];
const PART_NAMES = { head: 'Start of file', priority: 'Important part', tail: 'End of file' };
const STATE_TEXT = {
  idle: 'idle', finished: 'finished', warming: 'measuring', on_track: 'on track',
  at_risk: 'at risk', lost: 'likely late', unreachable: 'server offline',
  priority_done: 'priority done', deadline_passed: 'deadline passed',
};

const $ = id => document.getElementById(id);

let run = null;          // the run on screen: start time, deadline, parts
let clock = () => Date.now(); // the demo replays recorded runs on its own clock

export function setClock(fn) {
  clock = fn;
}
let speedHistory = [];

// ---------- formatting ----------

export function formatBytes(n) {
  if (!(n > 0)) return '0 B';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} kB`;
  return `${n} B`;
}

function formatSeconds(s) {
  const sign = s < 0 ? '-' : '';
  s = Math.abs(s);
  if (s < 60) return `${sign}${s.toFixed(0)} s`;
  const m = Math.floor(s / 60);
  return `${sign}${m} min ${String(Math.floor(s % 60)).padStart(2, '0')} s`;
}

function sinceStart(ms) {
  return run ? ((ms - run.startMs) / 1000).toFixed(1) : '0.0';
}

// ---------- server status ----------

async function checkHealth() {
  const pill = $('serverStatus');
  try {
    const res = await fetch(`${API}/health`, { signal: AbortSignal.timeout(2000) });
    const ok = res.ok;
    pill.className = `server ${ok ? 'pill-ok' : 'pill-bad'}`;
    pill.querySelector('.label').textContent = ok ? 'Server: online' : `Server: error ${res.status}`;
  } catch (e) {
    pill.className = 'server pill-bad';
    pill.querySelector('.label').textContent = 'Server: offline';
  }
}

// ---------- risk and network (called every second) ----------

function setBadge(state) {
  const badge = $('riskBadge');
  const known = STATES.includes(state) || ['finished', 'priority_done', 'deadline_passed'].includes(state) ? state : 'idle';
  badge.className = `badge state-${known}`;
  badge.textContent = STATE_TEXT[state] || state;
  badge.title = `Risk state: ${state}`;
}

function renderNetwork(m) {
  $('speedValue').textContent = `${(m.speed_bps / 1000).toFixed(0)} kB/s`;
  $('latencyValue').textContent = `${m.latency_ms.toFixed(0)} ms`;
  $('jitterValue').textContent = `${m.jitter_ms.toFixed(0)} ms`;
  $('lossValue').textContent = `${m.loss_pct.toFixed(0)} %`;
  const b = m.path === 'B';
  const path = $('pathPill');
  path.textContent = b ? 'B (switched)' : 'A';
  path.classList.toggle('switched', b);

  if (run && !run.finished) {
    speedHistory.push(m.speed_bps);
    if (speedHistory.length > SPARK_POINTS) speedHistory.shift();
    drawSpark();
  }
}

function drawSpark() {
  const max = Math.max(1, ...speedHistory);
  const step = 300 / (SPARK_POINTS - 1);
  const pts = speedHistory.map((v, i) => `${(i * step).toFixed(1)},${(58 - (v / max) * 54).toFixed(1)}`);
  $('speedLine').setAttribute('points', pts.join(' '));
}

function renderDeadline() {
  if (!run) return;
  const now = run.finished ? run.endMs : clock();
  const total = (run.deadlineMs - run.startMs) / 1000;
  const elapsed = (now - run.startMs) / 1000;
  const left = (run.deadlineMs - now) / 1000;
  const fill = $('deadlineBar');
  const line = $('deadlineText').parentElement;

  // Once the priority part is in, the countdown no longer matters: only the message stays.
  if (run.priorityDoneMs) {
    const early = (run.deadlineMs - run.priorityDoneMs) / 1000;
    $('deadlineText').textContent = early >= 0
      ? `Priority part done ${formatSeconds(early)} before the deadline`
      : `Priority part done ${formatSeconds(-early)} after the deadline`;
    line.classList.toggle('done-ok', early >= 0);
    line.classList.toggle('done-late', early < 0);
    $('elapsedText').textContent = '';
    fill.parentElement.hidden = true;
    return;
  }

  line.classList.remove('done-ok', 'done-late');
  fill.parentElement.hidden = false;
  fill.style.width = `${Math.min(100, Math.max(0, (elapsed / total) * 100))}%`;
  fill.classList.toggle('late', left < 0);
  $('deadlineText').textContent = left >= 0
    ? `Deadline in ${formatSeconds(left)}`
    : `Deadline passed ${formatSeconds(-left)} ago`;
  $('elapsedText').textContent = `${formatSeconds(elapsed)} of ${formatSeconds(total)}`;
}

/**
 * One tick of the risk loop.
 * mode: 'idle' (no upload), 'risk' (state from the policy) or 'unreachable' (server down).
 */
// The badge once the deadline question is settled, or null while it is still open.
function settledState() {
  if (!run) return null;
  if (run.finished) return 'finished';
  if (run.priorityDoneMs) return 'priority_done';
  if (clock() > run.deadlineMs) return 'deadline_passed';
  return null;
}

export function renderTick({ mode, policy, state, risk, metrics }) {
  renderNetwork(metrics);
  renderDeadline();
  const settled = settledState();
  if (mode === 'idle') {
    setBadge(settled || 'idle');
    $('pmissValue').textContent = '–';
    $('pmissBar').style.width = '0%';
    $('policyValue').textContent = run ? run.policy : '–';
    $('riskReason').textContent = run && run.finished ? 'The run is finished.' : 'No upload in progress.';
    return;
  }
  if (mode === 'unreachable') {
    setBadge(settled || 'unreachable');
    $('riskReason').textContent = 'Cannot reach the risk server (localhost:8000).';
    return;
  }
  setBadge(settled || state);
  const p = Math.max(0, Math.min(1, risk.p_miss));
  $('pmissValue').textContent = p.toFixed(2);
  const bar = $('pmissBar');
  bar.style.width = `${(p * 100).toFixed(0)}%`;
  bar.className = `bar-fill ${p >= 0.7 ? 'hot' : p >= 0.4 ? 'warm' : 'cool'}`;
  $('policyValue').textContent = policy;
  $('riskReason').textContent = risk.reason || '';
}

// ---------- run and parts ----------

function renderParts() {
  const bar = $('partsBar');
  const legend = $('partsLegend');
  bar.innerHTML = '';
  legend.innerHTML = '';
  const total = run.parts.reduce((s, p) => s + p.size, 0) || 1;
  for (const label of PART_ORDER) {
    const part = run.parts.find(p => p.label === label);
    if (!part) continue;
    const seg = document.createElement('div');
    seg.className = `seg seg-${label} status-${part.status}`;
    seg.style.flexGrow = String(part.size / total);
    const fill = document.createElement('div');
    fill.className = 'seg-fill';
    fill.style.width = `${Math.min(100, (part.sent / part.size) * 100)}%`;
    seg.appendChild(fill);
    bar.appendChild(seg);

    const item = document.createElement('div');
    item.className = `legend-item legend-${label}`;
    item.innerHTML = '<span class="swatch"></span><span class="name"></span><span class="bytes"></span><span class="status"></span>';
    item.querySelector('.name').textContent = PART_NAMES[label] || label;
    item.querySelector('.status').textContent = part.status;
    item.querySelector('.status').className = `status status-${part.status}`;
    item.querySelector('.bytes').textContent = `${formatBytes(part.sent)} / ${formatBytes(part.size)}`;
    legend.appendChild(item);
  }
  const sent = run.parts.reduce((s, p) => s + p.sent, 0);
  $('totalText').textContent = `${formatBytes(sent)} of ${formatBytes(total)} · ${((sent / total) * 100).toFixed(0)} %`;
}

// Title of the progress card: the file name in user mode, the run details in lab mode.
export function renderRunHeader() {
  if (!run) return;
  const lab = document.body.classList.contains('lab');
  const deadline = formatSeconds((run.deadlineMs - run.startMs) / 1000);
  $('runTitle').textContent = lab ? run.runName : (run.fileName || 'Upload');
  $('runSub').textContent = lab
    ? `${run.profile} · ${run.policy} · deadline ${deadline}`
    : `Deadline ${deadline} after Start`;
}

export function runStarted({ runName, profile, policy, startMs, deadlineMs, parts, fileName }) {
  run = {
    runName, profile, policy, startMs, deadlineMs,
    parts: parts.map(p => ({ ...p, sent: 0, status: 'waiting' })),
    priorityDoneMs: null, finished: false, endMs: null,
  };
  speedHistory = [];
  drawSpark();
  run.fileName = fileName;
  $('progressCard').hidden = false;
  renderRunHeader();
  $('resultBanner').hidden = true;
  $('activityLog').innerHTML = '';
  logLine('start', `Run started: ${formatSeconds((deadlineMs - startMs) / 1000)} deadline`);
  renderParts();
  renderDeadline();
}

export function partStatus(label, status) {
  if (!run) return;
  const part = run.parts.find(p => p.label === label);
  if (!part) return;
  const prev = part.status;
  part.status = status;
  if (status === 'uploading' && prev !== 'uploading') {
    logLine('part', `${label} part ${prev === 'paused' ? 'resumed' : 'started'}`);
  }
  if (status === 'done') logLine('done', `${label} part complete`);
  renderParts();
}

export function partProgress(label, sent) {
  if (!run) return;
  const part = run.parts.find(p => p.label === label);
  if (!part) return;
  part.sent = sent;
  renderParts();
}

export function priorityDone(ms) {
  if (!run) return;
  run.priorityDoneMs = ms;
  renderDeadline();
}

// type: 'reorder', 'switch', 'retry', or a UI-only event such as 'start' or 'part'.
export function actionLogged(type, detail) {
  logLine(type, detail);
}

function logLine(type, detail) {
  const log = $('activityLog');
  const li = document.createElement('li');
  li.className = `log-${type}`;
  const t = document.createElement('span');
  t.className = 'log-time';
  t.textContent = `+${sinceStart(clock())} s`;
  const kind = document.createElement('span');
  kind.className = 'log-type';
  kind.textContent = type;
  const text = document.createElement('span');
  text.className = 'log-text';
  text.textContent = detail;
  li.append(t, kind, text);
  log.prepend(li);
}

export function runFinished({ priorityOnTime, bytesOnTime, priorityBytes, joined, note }) {
  if (!run) return;
  run.finished = true;
  run.endMs = clock();
  renderDeadline();
  const banner = $('resultBanner');
  banner.hidden = false;
  banner.className = `result ${priorityOnTime ? 'result-ok' : 'result-late'}`;
  const head = priorityOnTime ? 'Priority part on time' : 'Priority part late';
  const bytes = `${formatBytes(bytesOnTime)} of ${formatBytes(priorityBytes)} arrived before the deadline.`;
  const join = note || (joined ? 'All parts joined. Run recorded.' : 'Joining the parts failed. Run still recorded.');
  banner.innerHTML = '<b></b><span></span><span></span>';
  banner.children[0].textContent = head;
  banner.children[1].textContent = bytes;
  banner.children[2].textContent = join;
  logLine(priorityOnTime ? 'done' : 'late', `${note ? 'Replay ended' : 'Run recorded'}: ${head.toLowerCase()}`);
}

// ---------- form ----------

export function showFormError(message) {
  const el = $('formError');
  el.textContent = message;
  el.hidden = !message;
}

export function setFormLocked(locked) {
  $('setupCard').classList.toggle('locked', locked);
  $('setupCard').hidden = locked; // only the progress is shown while a run is going

  for (const el of $('setupCard').querySelectorAll('input, select, button')) el.disabled = locked;
  if (locked) $('startBtn').textContent = 'Uploading…';
}

export function initUI() {
  checkHealth();
  setInterval(checkHealth, HEALTH_MS);
}
