// metrics.js: builds the CONTRACT Metrics object once per second.

const WINDOW = 10;
const latencies = [];
const outcomes = [];
const speedSamples = [];

const task = { total: 0, confirmed: 0, deadlineMs: 0 };

export function setTask(total, deadlineMs) {
  task.total = total;
  task.deadlineMs = deadlineMs;
}

export function setConfirmed(bytes) {
  task.confirmed = bytes;
}

function push(list, value) {
  list.push(value);
  if (list.length > WINDOW) list.shift();
}

// Times one request to the proxy. Records latency, or a failure for loss.
export async function probeLatency() {
  const t0 = performance.now();
  try {
    await fetch('http://localhost:1081/files/', {
      method: 'OPTIONS',
      headers: { 'Tus-Resumable': '1.0.0' },
    });
    push(latencies, performance.now() - t0);
    push(outcomes, true);
  } catch (e) {
    push(outcomes, false);
  }
}

function jitter() {
  if (latencies.length < 2) return 0;
  const mean = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const variance = latencies.reduce((a, b) => a + (b - mean) ** 2, 0) / latencies.length;
  return Math.sqrt(variance);
}

function lossPct() {
  if (outcomes.length === 0) return 0;
  const failed = outcomes.filter(ok => !ok).length;
  return (failed / outcomes.length) * 100;
}

function speedBps() {
  const now = Date.now();
  push(speedSamples, [now, task.confirmed]);
  while (speedSamples.length > 1 && now - speedSamples[0][0] > 5000) speedSamples.shift();
  const [t0, b0] = speedSamples[0];
  const dt = (now - t0) / 1000;
  return dt > 0 ? (task.confirmed - b0) / dt : 0;
}

// Builds one Metrics object, matching CONTRACT.md.
export function buildMetrics(path = 'A') {
  const latency = latencies.length ? latencies[latencies.length - 1] : 0;
  const now = Date.now();
  return {
    t: now,
    latency_ms: latency,
    jitter_ms: jitter(),
    loss_pct: lossPct(),
    speed_bps: speedBps(),
    remaining_bytes: Math.max(0, task.total - task.confirmed),
    confirmed_bytes: task.confirmed,
    deadline_s: Math.max(0, (task.deadlineMs - now) / 1000),
    path,
  };
}
