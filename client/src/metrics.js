// metrics.js: builds the CONTRACT Metrics object once per second.
// Measurements are cleared whenever a new task starts, so one run cannot
// leak samples into the next. Speed is never reported as negative.

const WINDOW = 10;
const latencies = [];
const outcomes = [];
let speedSamples = [];

// The path the upload is using now, "A" or "B". The uploader updates it.
let activePath = 'A';

export function setActivePath(path) {
  activePath = path;
}

const task = {
  total: 0, confirmed: 0, deadlineMs: 0, priorityTotal: 0, priorityConfirmed: 0,
  headTotal: 0, headConfirmed: 0, priorityFirst: false,
};

// headTotal: bytes before the priority range, sent before it in file order.
export function setTask(total, deadlineMs, priorityTotal, headTotal = 0) {
  task.total = total;
  task.priorityTotal = priorityTotal;
  task.priorityConfirmed = 0;
  task.headTotal = headTotal;
  task.headConfirmed = 0;
  task.priorityFirst = false;
  task.deadlineMs = deadlineMs;
  task.confirmed = 0;
  latencies.length = 0;
  outcomes.length = 0;
  speedSamples = [];
}

// bytes: confirmed in the whole file. priorityBytes / headBytes: confirmed in those parts.
export function setConfirmed(bytes, priorityBytes, headBytes = 0) {
  task.confirmed = bytes;
  task.priorityConfirmed = priorityBytes;
  task.headConfirmed = headBytes;
}

// Called when the priority part is sent before the rest of the head part.
export function setPriorityFirst() {
  task.priorityFirst = true;
}

// Bytes that still go out before the priority part is complete, in the current order.
function priorityAheadBytes() {
  const priorityLeft = Math.max(0, task.priorityTotal - task.priorityConfirmed);
  if (priorityLeft === 0) return 0;
  const headLeft = task.priorityFirst ? 0 : Math.max(0, task.headTotal - task.headConfirmed);
  return priorityLeft + headLeft;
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
  const bps = dt > 0 ? (task.confirmed - b0) / dt : 0;
  return Math.max(0, bps);
}

// Builds one Metrics object, matching CONTRACT.md.
export function buildMetrics(path = activePath) {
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
    priority_remaining_bytes: Math.max(0, task.priorityTotal - task.priorityConfirmed),
    priority_ahead_bytes: priorityAheadBytes(),
    deadline_s: Math.max(0, (task.deadlineMs - now) / 1000),
    path,
  };
}
