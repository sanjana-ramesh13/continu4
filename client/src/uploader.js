// uploader.js: splits the file into head, priority and tail parts. Before each part,
// it reads the confirmed risk state: at_risk or lost sends the priority part next,
// otherwise the parts go in file order. When a part stalls while the state is lost,
// it moves from path A (1081) to path B (1082), keeping the same upload ID.
// If a part already has all its bytes on the server, it is finished, not restarted.
// Every decision is queued and retried until the server records it. All parts are
// joined on the server in file order.
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';
import {setTask, setConfirmed} from './metrics.js';
import {getRiskState} from './risk.js';

const HOST = 'http://localhost';
const PATH_A = 1081;
const PATH_B = 1082;
const ENDPOINT = `${HOST}:${PATH_A}/files/`;
const STALL_MS = 8000;
const RESTART_MS = 3000;
const ACTION_RETRY_MS = 2000;
const ACTION_TIMEOUT_MS = 2000;   // a request that hangs while offline must not block the queue
const FILE_ORDER = ['head', 'priority', 'tail'];

// Which path new uploads start on. Once switched, later parts use path B too.
let activePort = PATH_A;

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
      const res = await fetch('http://localhost:8000/actions', {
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
      clearTimeout(timer);   // network down or timed out: keep the action and retry
    }
    break;
  }
  actionFlushing = false;
  if (actionQueue.length > 0) setTimeout(flushActions, ACTION_RETRY_MS);
}

// Retry as soon as the browser reports the connection is back.
window.addEventListener('online', flushActions);

// Queues a decision (CONTRACT Action: type, detail, t). t is the moment of the decision.
function logAction(type, detail) {
  actionQueue.push({ type, detail, t: Date.now() });
  flushActions();
}

/**
 * Upload one byte range as a tus partial upload, with checkpoints, a
 * single-restart stall guard, and a live switch from path A to path B.
 * Resolves with the URL of the finished part.
 */
function uploadPart(blob, metadata, label, fileOffset, reportProgress) {
  return new Promise((resolve, reject) => {
    let current = null;     // the live tus Upload for this part
    let knownUrl = null;    // the part's upload URL, once tus has created it
    let stallTimer = null;
    let restartPending = false;
    let finished = false;   // set once the part is complete, so no restart runs
    let sentSoFar = 0;      // bytes the server has confirmed for this part

    function armStallTimer() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => scheduleRestart('no progress for 8 seconds'), STALL_MS);
    }

    function finish(url) {
      if (finished) return;
      finished = true;
      clearTimeout(stallTimer);
      restartPending = false;
      resolve(url);
    }

    // Creates a tus Upload. If uploadUrl is given, tus resumes that upload
    // (it asks the server for the offset) instead of creating a new one.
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
          fetch('http://localhost:8000/checkpoints', {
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

    // Schedules exactly one restart. Three outcomes:
    // 1. All bytes already on the server: the part is finished, nothing restarts.
    // 2. State is lost and the part is on path A: switch to path B, then restart.
    // 3. Otherwise: restart on the same path.
    function scheduleRestart(reason) {
      if (restartPending || finished) return;
      restartPending = true;

      if (sentSoFar >= blob.size) {
        console.warn(`[${label}] All bytes already on the server, finishing part`);
        finish(knownUrl || (current && current.url));
        return;
      }

      const url = current && (current.url || knownUrl);
      if (getRiskState() === 'lost' && activePort === PATH_A && url) {
        activePort = PATH_B;
        knownUrl = url.replace(`:${PATH_A}`, `:${PATH_B}`);
        console.warn(`[${label}] Switching to path B (${PATH_B}): ${reason}`);
        logAction('switch', `${label}: moved from path A to path B (risk lost)`);

        const old = current;
        current = makeUpload(knownUrl);
        // Stop the old upload's requests. abort(false) keeps the server's upload.
        Promise.resolve(old.abort(false)).catch(() => {});
      } else {
        console.warn(`[${label}] Restarting in ${RESTART_MS / 1000}s: ${reason}`);
      }

      setTimeout(() => {
        restartPending = false;
        if (finished) return;
        current.start();
        armStallTimer();
      }, RESTART_MS);
    }

    current = makeUpload(null);
    current.start();
    armStallTimer();
  });
}

// Chooses the next part and logs the decision.
function pickNext(pending) {
  const state = getRiskState();
  const atRisk = state === 'at_risk' || state === 'lost';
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

  logAction('reorder', `next part ${pending[choice.index].label}: ${choice.reason}`);
  return choice;
}

/**
 * Start uploading the selected file.
 * @param {File} file - the file object from the file input.
 * @param {string} priority - "priority" or "normal".
 * @param {number} deadlineMs - deadline expressed as epoch milliseconds.
 * @param {number} prStartPct - start of the priority range, 0 to 100.
 * @param {number} prEndPct - end of the priority range, 0 to 100.
 */
export async function startUpload(file, priority, deadlineMs, prStartPct, prEndPct) {
  const size = file.size;
  const a = Math.round((prStartPct / 100) * size);
  const b = Math.round((prEndPct / 100) * size);
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(size, Math.max(a, b));

  const metadata = {
    filename: file.name,
    filetype: file.type || 'application/octet-stream',
    priority,
    deadline_epoch_ms: deadlineMs,
  };

  setTask(size, deadlineMs);
  setConfirmed(0);

  const pending = [
    { label: 'priority', blob: file.slice(start, end), fileOffset: start },
    { label: 'head', blob: file.slice(0, start), fileOffset: 0 },
    { label: 'tail', blob: file.slice(end, size), fileOffset: end },
  ].filter(p => p.blob.size > 0);

  const urls = {};
  let doneBytes = 0;

  while (pending.length > 0) {
    const { index, reason } = pickNext(pending);
    const p = pending.splice(index, 1)[0];
    console.log(`Next part: ${p.label} (${reason})`);

    urls[p.label] = await uploadPart(
      p.blob, metadata, p.label, p.fileOffset,
      sent => setConfirmed(doneBytes + sent)
    );
    doneBytes += p.blob.size;
  }

  // Join in file order, regardless of the order the parts were uploaded.
  const order = FILE_ORDER.filter(k => urls[k]);
  console.log('Joining parts in file order:', order);

  const joinRes = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Concat': `final;${order.map(k => urls[k]).join(' ')}`,
      'Upload-Length': '0',
    },
  });
  console.log('Join status', joinRes.status);
  if (joinRes.ok) console.log('Upload complete');
}

export function bindUI() {
  const fileInput = document.getElementById('fileInput');
  const prioritySelect = document.getElementById('prioritySelect');
  const deadlineInput = document.getElementById('deadlineInput');
  const prStart = document.getElementById('prStart');
  const prEnd = document.getElementById('prEnd');
  const startBtn = document.getElementById('startBtn');

  startBtn.addEventListener('click', () => {
    const file = fileInput.files[0];
    if (!file) { alert('Select a file first'); return; }
    const s = Number(prStart.value);
    const e = Number(prEnd.value);
    if (s < 0 || e > 100 || s > e) { alert('Priority range must be 0 to 100, start before end'); return; }
    startUpload(file, prioritySelect.value, Number(deadlineInput.value), s, e);
  });
}

bindUI();
