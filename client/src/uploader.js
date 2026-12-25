// uploader.js: splits the file into head, priority and tail parts. Before each part,
// it reads the confirmed risk state. If risk rises while the head part is uploading, the
// head is paused, the priority part goes first, and the head resumes afterwards. When a part stalls while the state is lost, it
// moves from path A (1081) to path B (1082). Each run is recorded automatically:
// a start signal when the upload begins, and a stop signal with whether the priority
// part arrived before the deadline.
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';
import {setTask, setConfirmed, setActivePath, setPriorityFirst} from './metrics.js';
import {getRiskState, getPolicy, setPolicy} from './risk.js';

const API = 'http://localhost:8000';
const HOST = 'http://localhost';
const PATH_A = 1081;
const PATH_B = 1082;
const STALL_MS = 8000;
const RESTART_MS = 3000;
const RETRY_MS = 2000;
const YIELD_CHECK_MS = 500;
const ACTION_TIMEOUT_MS = 2000;
const JOIN_ATTEMPTS = 3;
const JOIN_TIMEOUT_MS = 30000;
const FILE_ORDER = ['head', 'priority', 'tail'];

let activePort = PATH_A;
let currentRun = null; // run name sent with each action

// no_action is the passive baseline: file order, always path A, no interventions logged.
// Stall restarts still happen under every policy, because they only resume the upload.
function policyActs() {
  return getPolicy() !== 'no_action';
}

// Decisions waiting to be recorded on the server. Each stays until the server returns 200.
const actionQueue = [];
let actionFlushing = false;

async function flushActions() {
  if (actionFlushing) return;
  actionFlushing = true;
  while (actionQueue.length > 0) {
    const action = actionQueue[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ACTION_TIMEOUT_MS);
    try {
      const res = await fetch(`${API}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        actionQueue.shift();
        continue;
      }
    } catch (e) {
      clearTimeout(timer);
    }
    break;
  }
  actionFlushing = false;
  if (actionQueue.length > 0) setTimeout(flushActions, RETRY_MS);
}

window.addEventListener('online', flushActions);

function logAction(type, detail) {
  actionQueue.push({ type, detail, t: Date.now(), run: currentRun });
  flushActions();
}

// Sends a POST and keeps retrying until the server accepts it. Used for run stop.
async function postWithRetry(path, body) {
  while (true) {
    try {
      const res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) return;
    } catch (e) {
      // Network down or server not running: try again.
    }
    await new Promise(r => setTimeout(r, RETRY_MS));
  }
}

// Registers the run before any byte is sent. Throws if the server refuses the name
// or cannot be reached, because such a run would not be recorded correctly.
async function startRun(body) {
  let res;
  try {
    res = await fetch(`${API}/run/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error('Cannot reach the server (localhost:8000), so the run was not started');
  }
  if (!res.ok) {
    const reply = await res.json().catch(() => ({}));
    throw new Error(reply.error || `The server refused the run (status ${res.status})`);
  }
}

// Joins the parts on the path in use now, so a dead path A cannot block a switched run.
// Returns true on success. It never throws, so the run result is always recorded.
async function joinParts(partUrls) {
  const base = `${HOST}:${activePort}/files/`;
  const urls = partUrls.map(url => url.replace(/:\d+\//, `:${activePort}/`));
  for (let attempt = 1; attempt <= JOIN_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(base, {
        method: 'POST',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Concat': `final;${urls.join(' ')}`,
        },
        signal: AbortSignal.timeout(JOIN_TIMEOUT_MS),
      });
      console.log('Join status', res.status);
      if (res.ok) return true;
    } catch (e) {
      console.error(`Join attempt ${attempt} failed:`, e);
    }
    if (attempt < JOIN_ATTEMPTS) await new Promise(r => setTimeout(r, RETRY_MS));
  }
  return false;
}

/**
 * Upload one byte range as a tus partial upload, with checkpoints, a
 * single-restart stall guard, and a live switch from path A to path B.
 * Resolves with { paused: false, url } when the part is finished. If shouldYield()
 * returns true first, the part is paused and it resolves with { paused: true, url, sent }.
 * Pass that result back as `resume` to continue from the server's confirmed offset.
 */
function uploadPart(blob, metadata, label, fileOffset, reportProgress, shouldYield, resume) {
  return new Promise((resolve, reject) => {
    let current = null;
    // A switch may have happened while this part was paused, so use the active path.
    let knownUrl = resume ? resume.url.replace(/:\d+\//, `:${activePort}/`) : null;
    let stallTimer = null;
    let restartPending = false;
    let finished = false;
    let sentSoFar = resume ? resume.sent : 0;
    let yieldTimer = null;

    function armStallTimer() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => scheduleRestart('no progress for 8 seconds'), STALL_MS);
    }

    function finish(url) {
      if (finished) return;
      finished = true;
      clearTimeout(stallTimer);
      clearInterval(yieldTimer);
      restartPending = false;
      resolve({ paused: false, url });
    }

    // Stops this part so another can go first. The server keeps the bytes it has.
    function pauseIfAsked() {
      const url = knownUrl || (current && current.url);
      if (finished || !url || sentSoFar >= blob.size || !shouldYield()) return;
      finished = true;
      clearTimeout(stallTimer);
      clearInterval(yieldTimer);
      Promise.resolve(current.abort(false)).catch(() => {});
      resolve({ paused: true, url, sent: sentSoFar });
    }

    function makeUpload(uploadUrl) {
      const opts = {
        endpoint: `${HOST}:${activePort}/files/`,
        headers: { 'Upload-Concat': 'partial' },
        chunkSize: CHUNK_SIZE,
        metadata: { ...metadata, part: label },
        retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
        onError: err => {
          if (u !== current || finished) return;
          console.error(`[${label}] Upload error:`, err);
          scheduleRestart('upload error');
        },
        onProgress: (sent, total) => {
          if (u !== current || finished) return;
          sentSoFar = sent;
          reportProgress(sent);
          armStallTimer();
          console.log(`[${label}] Uploaded ${sent}/${total}`);
        },
        onSuccess: () => {
          if (u !== current) return;
          finish(u.url || knownUrl);
        },
        onChunkComplete: async (chunkSize, bytesUploaded) => {
          if (u !== current || finished) return;
          const offset = bytesUploaded - chunkSize;
          const chunk = blob.slice(offset, bytesUploaded);
          const hash = await computeChunkHash(new Uint8Array(await chunk.arrayBuffer()));
          fetch(`${API}/checkpoints`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ offset: fileOffset + offset, sha256: hash }),
          })
            .then(r => r.json())
            .then(res => console.log(`[${label}] Checkpoint stored`, res))
            .catch(e => console.error(`[${label}] Checkpoint error`, e));
        },
        onShouldRetry: (error) => {
          const status = error.originalResponse ? error.originalResponse.getStatus() : null;
          if (status === null) return true;
          if (status === 429) return true;
          return status >= 500 && status <= 599;
        },
      };
      if (uploadUrl) opts.uploadUrl = uploadUrl;
      const u = new Upload(blob, opts);
      return u;
    }

    function scheduleRestart(reason) {
      if (restartPending || finished) return;
      restartPending = true;

      if (sentSoFar >= blob.size) {
        console.warn(`[${label}] All bytes already on the server, finishing part`);
        finish(knownUrl || (current && current.url));
        return;
      }

      const url = current && (current.url || knownUrl);
      if (policyActs() && getRiskState() === 'lost' && activePort === PATH_A) {
        activePort = PATH_B;
        setActivePath('B');
        // No URL yet means path A never answered the creation request: create it on path B.
        knownUrl = url ? url.replace(`:${PATH_A}`, `:${PATH_B}`) : null;
        console.warn(`[${label}] Switching to path B (${PATH_B}): ${reason}`);
        logAction('switch', `${label}: moved from path A to path B (risk lost)`);

        const old = current;
        current = makeUpload(knownUrl);
        Promise.resolve(old.abort(false)).catch(() => {});
      } else {
        // Stop the stalled request first, so two requests never write to the same part.
        Promise.resolve(current.abort(false)).catch(() => {});
        console.warn(`[${label}] Restarting in ${RESTART_MS / 1000}s: ${reason}`);
      }

      setTimeout(() => {
        restartPending = false;
        if (finished) return;
        current.start();
        armStallTimer();
      }, RESTART_MS);
    }

    current = makeUpload(knownUrl);
    current.start();
    armStallTimer();
    yieldTimer = setInterval(pauseIfAsked, YIELD_CHECK_MS);
  });
}

// True when the chosen policy may act and reports that the priority part is in danger.
function riskIsHigh() {
  const state = getRiskState();
  return policyActs() && (state === 'at_risk' || state === 'lost');
}

function pickNext(pending) {
  const state = getRiskState();
  const atRisk = riskIsHigh();
  let choice = null;

  if (atRisk) {
    const i = pending.findIndex(p => p.label === 'priority');
    if (i !== -1) choice = { index: i, reason: `risk is ${state}` };
  }
  if (!choice) {
    for (const label of FILE_ORDER) {
      const i = pending.findIndex(p => p.label === label);
      if (i !== -1) { choice = { index: i, reason: `risk is ${state}, file order` }; break; }
    }
  }
  if (!choice) choice = { index: 0, reason: 'fallback' };

  if (policyActs()) logAction('reorder', `next part ${pending[choice.index].label}: ${choice.reason}`);
  return choice;
}

/**
 * Start uploading the selected file, recording the run.
 * @param {File} file - the file object from the file input.
 * @param {string} priority - "priority" or "normal".
 * @param {number} deadlineMs - deadline expressed as epoch milliseconds.
 * @param {number} prStartPct - start of the priority range, 0 to 100.
 * @param {number} prEndPct - end of the priority range, 0 to 100.
 * @param {string} runName - name of this run, used for the CSV file.
 * @param {string} profile - the network profile this run is labelled with.
 * @param {string} policy - "no_action", "rules" or "rules_model"; fixed for the whole run.
 */
export async function startUpload(file, priority, deadlineMs, prStartPct, prEndPct, runName, profile, policy) {
  // The server writes one CSV row per metrics sample once the run is registered.
  await startRun({ name: runName, profile, policy });
  currentRun = runName;

  setPolicy(policy);
  activePort = PATH_A; // a switch in an earlier run must not carry over
  setActivePath('A');
  console.log(`Policy for this run: ${policy}`);

  const size = file.size;
  const a = Math.round((prStartPct / 100) * size);
  const b = Math.round((prEndPct / 100) * size);
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(size, Math.max(a, b));
  const priorityBytes = end - start;

  const metadata = {
    filename: file.name,
    filetype: file.type || 'application/octet-stream',
    priority,
    deadline_epoch_ms: deadlineMs,
  };

  setTask(size, deadlineMs, priorityBytes, start);
  setConfirmed(0, 0);

  let priorityDoneAt = null;
  let priorityBytesOnTime = 0;

  const pending = [
    { label: 'priority', blob: file.slice(start, end), fileOffset: start },
    { label: 'head', blob: file.slice(0, start), fileOffset: 0 },
    { label: 'tail', blob: file.slice(end, size), fileOffset: end },
  ].filter(p => p.blob.size > 0);

  const urls = {};
  const sentBytes = {}; // per part, so a paused part's bytes stay counted

  while (pending.length > 0) {
    const { index, reason } = pickNext(pending);
    const p = pending.splice(index, 1)[0];
    const isPriority = p.label === 'priority';
    if (isPriority) setPriorityFirst(); // any head bytes left now go after it
    console.log(`Next part: ${p.label} (${reason})`);

    const result = await uploadPart(
      p.blob, metadata, p.label, p.fileOffset,
      sent => {
        sentBytes[p.label] = sent;
        setConfirmed(Object.values(sentBytes).reduce((sum, n) => sum + n, 0),
          sentBytes.priority || 0, sentBytes.head || 0);
        // Bytes of the priority part confirmed while still before the deadline.
        if (isPriority && Date.now() <= deadlineMs) {
          priorityBytesOnTime = Math.max(priorityBytesOnTime, sent);
        }
      },
      // Give way only while the priority part is still waiting.
      () => riskIsHigh() && pending.some(q => q.label === 'priority'),
      p.resume
    );

    if (result.paused) {
      logAction('reorder', `paused ${p.label} at ${result.sent} bytes: risk is ${getRiskState()}`);
      pending.push({ ...p, resume: result });
      continue;
    }
    urls[p.label] = result.url;
    if (isPriority) priorityDoneAt = Date.now();
  }

  const order = FILE_ORDER.filter(k => urls[k]);
  console.log('Joining parts in file order:', order);

  const joined = await joinParts(order.map(k => urls[k]));
  if (joined) console.log('Upload complete');

  // The priority part is on time if it finished before the deadline.
  const priorityOnTime = priorityDoneAt !== null && priorityDoneAt <= deadlineMs;
  const bytesOnTime = priorityOnTime ? priorityBytes : priorityBytesOnTime;
  await postWithRetry('/run/stop', {
    priority_on_time: priorityOnTime,
    priority_bytes_on_time: bytesOnTime,
  });
  console.log(`Run ${runName} recorded: priority on time = ${priorityOnTime}`);
  if (!joined) throw new Error('All parts arrived, but joining them failed. The run was still recorded.');
}

export function bindUI() {
  const fileInput = document.getElementById('fileInput');
  const prioritySelect = document.getElementById('prioritySelect');
  const deadlineSeconds = document.getElementById('deadlineSeconds');
  const prStart = document.getElementById('prStart');
  const prEnd = document.getElementById('prEnd');
  const runName = document.getElementById('runName');
  const profileSelect = document.getElementById('profileSelect');
  const policySelect = document.getElementById('policySelect');
  const startBtn = document.getElementById('startBtn');

  startBtn.addEventListener('click', () => {
    const file = fileInput.files[0];
    if (!file) { alert('Select a file first'); return; }
    const s = Number(prStart.value);
    const e = Number(prEnd.value);
    if (s < 0 || e > 100 || s > e) { alert('Priority range must be 0 to 100, start before end'); return; }
    // An empty or past deadline would turn off the risk check and the recording.
    const deadlineS = Number(deadlineSeconds.value);
    if (!(deadlineS > 0)) { alert('Enter a deadline in seconds from Start, for example 380'); return; }
    if (!runName.value.trim()) { alert('Enter a run name, for example steady_1'); return; }
    startBtn.disabled = true; // one upload at a time, so runs cannot mix
    startUpload(
      file, prioritySelect.value, Date.now() + deadlineS * 1000, s, e,
      runName.value.trim(), profileSelect.value, policySelect.value
    )
      .catch(err => { console.error(err); alert(err.message); })
      .finally(() => { startBtn.disabled = false; });
  });
}

bindUI();
