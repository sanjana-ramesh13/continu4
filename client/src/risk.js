// risk.js: every second, measures the network, sends the Metrics to /metrics,
// and shows the Risk returned by the server. Exposes the confirmed state to the uploader.
// The first readings are warm-up, and "lost" must be seen on several readings in a row
// before it counts, so a start-up estimate cannot trigger a switch.

import { probeLatency, buildMetrics } from './metrics.js';

const API = 'http://localhost:8000/metrics';
const WARMUP_TICKS = 5;     // ignore the first readings while the speed estimate settles
const LOST_CONFIRM = 3;     // "lost" must appear this many readings in a row

let latestState = 'warming';
let ticks = 0;
let lostStreak = 0;

// The confirmed state the uploader reads when it chooses the next part.
export function getRiskState() {
  return latestState;
}

function ensureDisplay() {
  let el = document.getElementById('riskDisplay');
  if (!el) {
    el = document.createElement('div');
    el.id = 'riskDisplay';
    document.body.appendChild(el);
  }
  return el;
}

// Turns one raw server reading into the confirmed state.
function confirm(rawState) {
  ticks++;
  if (ticks <= WARMUP_TICKS) return 'warming';
  if (rawState === 'lost') {
    lostStreak++;
    return lostStreak >= LOST_CONFIRM ? 'lost' : 'warming';
  }
  lostStreak = 0;
  return rawState;
}

function showRisk(risk, metrics) {
  const rawState = metrics.speed_bps > 0 ? risk.state : 'warming';
  latestState = confirm(rawState);
  const el = ensureDisplay();
  el.innerHTML = `
    <strong>State:</strong> ${latestState}<br>
    <strong>p_miss:</strong> ${risk.p_miss.toFixed(2)}<br>
    <strong>Reason:</strong> ${risk.reason}<br>
    <strong>Latency:</strong> ${metrics.latency_ms.toFixed(0)} ms,
    <strong>Jitter:</strong> ${metrics.jitter_ms.toFixed(0)} ms,
    <strong>Loss:</strong> ${metrics.loss_pct.toFixed(0)}%,
    <strong>Speed:</strong> ${(metrics.speed_bps / 1000).toFixed(0)} kB/s
  `;
}

function showUnreachable(metrics) {
  latestState = 'unreachable';
  const el = ensureDisplay();
  el.innerHTML = `
    <strong>State:</strong> network unreachable<br>
    <strong>Reason:</strong> cannot reach the risk server (localhost:8000)<br>
    <strong>Latency:</strong> ${metrics.latency_ms.toFixed(0)} ms,
    <strong>Jitter:</strong> ${metrics.jitter_ms.toFixed(0)} ms,
    <strong>Loss:</strong> ${metrics.loss_pct.toFixed(0)}%,
    <strong>Speed:</strong> ${(metrics.speed_bps / 1000).toFixed(0)} kB/s
  `;
}

export async function riskTick() {
  await probeLatency();
  const metrics = buildMetrics('A');
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metrics),
    });
    const risk = await res.json();
    showRisk(risk, metrics);
  } catch (e) {
    showUnreachable(metrics);
  }
}

export function startRiskLoop() {
  setInterval(riskTick, 1000);
}
