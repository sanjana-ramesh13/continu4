// risk.js: every second, measures the network, sends the Metrics to /metrics,
// and shows the Risk returned by the server. Exposes the latest state to the uploader.

import { probeLatency, buildMetrics } from './metrics.js';

const API = 'http://localhost:8000/metrics';
let latestState = 'unknown';

// The state the uploader reads when it chooses the next part.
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

function showRisk(risk, metrics) {
  // Speed 0 means no measurement yet, so the server's "lost" is not a real risk.
  latestState = metrics.speed_bps > 0 ? risk.state : 'warming';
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
