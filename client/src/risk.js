// risk.js: every second, measures the network. While a real upload runs, it records the
// sample (/metrics) and gets the risk state for the chosen policy:
//   no_action and rules: the formula state from /metrics
//   rules_model: the trained model's state from /predict
// Outside a run nothing is sent. Exposes the confirmed state and the policy to the uploader.

import { probeLatency, buildMetrics } from './metrics.js';
import { renderTick } from './ui.js';

const API = 'http://localhost:8000';
const WARMUP_TICKS = 5;
const LOST_CONFIRM = 3;

let policy = 'rules';
let latestState = 'idle';
let activeTicks = 0;
let lostStreak = 0;

export function setPolicy(p) {
  policy = p;
  activeTicks = 0;
  lostStreak = 0;
  latestState = 'warming';
}

export function getPolicy() {
  return policy;
}

export function getRiskState() {
  return latestState;
}

function isActive(m) {
  return m.deadline_s > 0 && m.remaining_bytes > 0 && m.confirmed_bytes > 0;
}

function confirm(rawState) {
  activeTicks++;
  if (activeTicks <= WARMUP_TICKS) return 'warming';
  if (rawState === 'lost') {
    lostStreak++;
    return lostStreak >= LOST_CONFIRM ? 'lost' : 'warming';
  }
  lostStreak = 0;
  return rawState;
}

function showIdle(metrics) {
  renderTick({ mode: 'idle', metrics });
}

function showRisk(risk, metrics) {
  // After warm-up, zero speed is a real stall, not missing data: a confirmed 'lost' is
  // kept, and any other state follows the policy's verdict. During warm-up, confirm()
  // returns 'warming' whatever the sample says.
  const stalled = metrics.speed_bps <= 0;
  if (!(stalled && latestState === 'lost')) latestState = confirm(risk.state);
  renderTick({ mode: 'risk', policy, state: latestState, risk, metrics });
}

function showUnreachable(metrics) {
  latestState = 'unreachable';
  renderTick({ mode: 'unreachable', policy, metrics });
}

export async function riskTick() {
  await probeLatency();
  const metrics = buildMetrics();

  if (!isActive(metrics)) {
    activeTicks = 0;
    lostStreak = 0;
    latestState = 'idle';
    showIdle(metrics);
    return;
  }

  try {
    // Always record the sample first, so every policy's run has the same rows.
    const recRes = await fetch(`${API}/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metrics),
    });
    let risk = await recRes.json();

    if (policy === 'rules_model') {
      const res = await fetch(`${API}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metrics),
      });
      risk = await res.json();
      if (!risk.state) throw new Error(risk.error || 'no model state');
    }
    showRisk(risk, metrics);
  } catch (e) {
    showUnreachable(metrics);
  }
}

export function startRiskLoop() {
  setInterval(riskTick, 1000);
}
