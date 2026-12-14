// risk.js: every second, measures the network, sends the Metrics to /metrics,
// and shows the Risk returned by the server. If the server cannot be reached,
// it shows the locally measured network state instead.

import { probeLatency, buildMetrics } from './metrics.js';

const API = 'http://localhost:8000/metrics';

function ensureDisplay() {
  let el = document.getElementById('riskDisplay');
  if (!el) {
    el = document.createElement('div');
    el.id = 'riskDisplay';
    el.style.marginTop = '16px';
    el.style.fontFamily = 'monospace';
    document.body.appendChild(el);
  }
  return el;
}

function showRisk(risk, metrics) {
  const el = ensureDisplay();
  el.innerHTML = `
    <strong>State:</strong> ${risk.state}<br>
    <strong>p_miss:</strong> ${risk.p_miss.toFixed(2)}<br>
    <strong>Reason:</strong> ${risk.reason}<br>
    <strong>Latency:</strong> ${metrics.latency_ms.toFixed(0)} ms,
    <strong>Jitter:</strong> ${metrics.jitter_ms.toFixed(0)} ms,
    <strong>Loss:</strong> ${metrics.loss_pct.toFixed(0)}%,
    <strong>Speed:</strong> ${(metrics.speed_bps / 1000).toFixed(0)} kB/s
  `;
}

// Shown when the server cannot be reached: the local network measurements are still live.
function showUnreachable(metrics) {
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
