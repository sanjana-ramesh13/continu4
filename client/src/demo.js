// demo.js: replays recorded runs for the GitHub Pages demo. Nothing is uploaded and
// nothing is simulated: every sample, risk value and action comes from data/runs/
// (exported by scripts/export_demo_data.py). All runs used an emulated network.

import * as ui from './ui.js';

const WARMUP_TICKS = 5;   // same confirmation as client/src/risk.js
const LOST_CONFIRM = 3;
const BASE_MS = 1e12;     // replay clock origin (a non-zero time, so no check mistakes it for "unset")
const END_NOTE = 'Replay ends at the deadline, where the recording stops. In a real run the rest of the file keeps uploading.';

const $ = id => document.getElementById(id);

let runs = [];
let timer = null;
let replayMs = BASE_MS;
ui.setClock(() => replayMs);

// ---------- risk confirmation, as on the real page ----------

function makeConfirmer() {
  let ticks = 0;
  let lostStreak = 0;
  let state = 'warming';
  return (raw, speed) => {
    if (speed <= 0 && state === 'lost') return state; // a stall keeps a confirmed 'lost'
    ticks++;
    if (ticks <= WARMUP_TICKS) return (state = 'warming');
    if (raw === 'lost') {
      lostStreak++;
      return (state = lostStreak >= LOST_CONFIRM ? 'lost' : 'warming');
    }
    lostStreak = 0;
    return (state = raw);
  };
}

// ---------- replay ----------

function stop() {
  clearInterval(timer);
  timer = null;
  $('startBtn').textContent = 'Play replay';
}

function play(run, speed) {
  stop();
  document.body.classList.add('lab'); // show the run name, profile and policy
  const { head, priority, tail } = run.sizes;
  const deadlineMs = BASE_MS + run.deadline_s * 1000;
  replayMs = BASE_MS;
  ui.runStarted({
    runName: run.run, profile: run.profile, policy: run.policy,
    startMs: BASE_MS, deadlineMs, fileName: '50 MB file',
    parts: [{ label: 'head', size: head }, { label: 'priority', size: priority }, { label: 'tail', size: tail }],
  });
  $('progressCard').scrollIntoView({ behavior: 'smooth', block: 'start' });

  const useModel = run.policy === 'rules_model';
  const confirm = makeConfirmer();
  const sent = { head: 0, priority: 0, tail: 0 };
  const status = { head: 'waiting', priority: 'waiting', tail: 'waiting' };
  const sizes = { head, priority, tail };
  let index = 0;
  let actionIndex = 0;
  let priorityDone = false;

  function setStatus(label, value) {
    if (status[label] === value) return;
    status[label] = value;
    ui.partStatus(label, value);
  }

  function step() {
    if (index >= run.samples.length) {
      stop();
      replayMs = deadlineMs;
      const r = run.result;
      // The last sample is about a second before the deadline; show the recorded total.
      ui.partProgress('priority', Math.max(sent.priority, r.priority_bytes_on_time));
      ui.runFinished({
        priorityOnTime: r.priority_on_time, bytesOnTime: r.priority_bytes_on_time,
        priorityBytes: priority, joined: true, note: END_NOTE,
      });
      ui.renderTick({ mode: 'idle', metrics: run.samples[run.samples.length - 1] });
      return;
    }
    const s = run.samples[index++];

    // Actions the policy took up to this second, at their own time.
    while (actionIndex < run.actions.length && run.actions[actionIndex].t <= s.t) {
      const a = run.actions[actionIndex++];
      replayMs = BASE_MS + Math.max(0, a.t);
      ui.actionLogged(a.type, a.detail);
    }
    replayMs = BASE_MS + s.t;

    // Split the confirmed bytes into parts: the priority part is known; the rest goes to
    // the head first, because the tail is always sent last.
    const prioritySent = priority - s.priority_remaining_bytes;
    const other = Math.max(0, s.confirmed_bytes - prioritySent);
    const now = { priority: prioritySent, head: Math.min(head, other), tail: Math.max(0, other - head) };

    const grew = Object.keys(now).filter(k => now[k] > sent[k]);
    for (const label of Object.keys(now)) {
      sent[label] = now[label];
      ui.partProgress(label, now[label]);
      if (now[label] >= sizes[label]) setStatus(label, 'done');
      else if (grew.includes(label)) setStatus(label, 'uploading');
      else if (grew.length > 0 && now[label] > 0) setStatus(label, 'paused');
    }
    if (!priorityDone && now.priority >= priority) {
      priorityDone = true;
      ui.priorityDone(replayMs);
    }

    const raw = useModel
      ? { p_miss: s.model_p_miss, state: s.model_state }
      : { p_miss: s.p_miss, state: s.state };
    const state = confirm(raw.state, s.speed_bps);
    const who = useModel ? 'Model' : 'Formula';
    ui.renderTick({
      mode: 'risk', policy: run.policy, state,
      risk: { p_miss: raw.p_miss, reason: `${who}: risk of missing the deadline is ${raw.p_miss.toFixed(2)}.` },
      metrics: s,
    });
  }

  step();
  timer = setInterval(step, 1000 / speed);
  $('startBtn').textContent = 'Stop replay';
}

// ---------- page ----------

function selectedRun() {
  const el = document.querySelector('input[name="scenario"]:checked');
  return el ? runs.find(r => r.run === el.value) : null;
}

function renderScenarios() {
  const list = $('scenarioList');
  list.innerHTML = '';
  runs.forEach((run, i) => {
    const label = document.createElement('label');
    label.className = 'scenario';
    label.innerHTML = '<input type="radio" name="scenario"><span><b></b><small></small><em></em></span>';
    const input = label.querySelector('input');
    input.value = run.run;
    input.checked = i === 0;
    label.querySelector('b').textContent = run.title;
    label.querySelector('small').textContent = `${run.description} Deadline ${Math.round(run.deadline_s)} s.`;
    const tag = label.querySelector('em');
    tag.textContent = run.result.priority_on_time ? 'on time' : 'late';
    tag.className = run.result.priority_on_time ? 'tag-ok' : 'tag-late';
    list.appendChild(label);
  });
}

async function init() {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}demo-runs.json`);
    runs = (await res.json()).runs;
  } catch (e) {
    $('formError').textContent = 'Could not load the recorded runs.';
    $('formError').hidden = false;
    return;
  }
  renderScenarios();
  $('startBtn').addEventListener('click', () => {
    if (timer) { stop(); return; }
    const run = selectedRun();
    const speed = Number(document.querySelector('input[name="speed"]:checked').value);
    if (run) play(run, speed);
  });
}

init();
