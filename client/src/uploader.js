// uploader.js: splits the file into head, priority and tail parts. Before each part,
// it reads the live risk state: at_risk or lost sends the priority part next,
// otherwise the parts go in file order. Each decision is logged to /actions.
// All parts are joined on the server in file order.
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';
import {setTask, setConfirmed} from './metrics.js';
import {getRiskState} from './risk.js';

const ENDPOINT = 'http://localhost:1081/files/';
const STALL_MS = 8000;
const RESTART_MS = 3000;
const FILE_ORDER = ['head', 'priority', 'tail'];

/**
 * Upload one byte range as a tus partial upload, with checkpoints and a
 * single-restart stall guard. Resolves with the URL of the finished part.
 */
function uploadPart(blob, metadata, label, fileOffset, reportProgress) {
  return new Promise((resolve, reject) => {
    let stallTimer = null;
    let restartPending = false;

    function scheduleRestart(reason) {
      if (restartPending) return;
      restartPending = true;
      console.warn(`[${label}] Restarting in ${RESTART_MS / 1000}s: ${reason}`);
      setTimeout(() => {
        restartPending = false;
        part.start();
        armStallTimer();
      }, RESTART_MS);
    }

    function armStallTimer() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => scheduleRestart('no progress for 8 seconds'), STALL_MS);
    }

    const part = new Upload(blob, {
      endpoint: ENDPOINT,
      headers: { 'Upload-Concat': 'partial' },
      chunkSize: CHUNK_SIZE,
      metadata: { ...metadata, part: label },
      retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
      onError: err => {
        console.error(`[${label}] Upload error:`, err);
        scheduleRestart('upload error');
      },
      onProgress: (sent, total) => {
        reportProgress(sent);
        armStallTimer();
        console.log(`[${label}] Uploaded ${sent}/${total}`);
      },
      onSuccess: () => {
        clearTimeout(stallTimer);
        restartPending = false;
        resolve(part.url);
      },
      onChunkComplete: async (chunkSize, bytesUploaded) => {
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
    });
    part.start();
    armStallTimer();
  });
}

// Chooses the next part and logs the decision to /actions.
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

  // Record the decision on the server (CONTRACT Action: type, detail, t).
  fetch('http://localhost:8000/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'reorder',
      detail: `next part ${pending[choice.index].label}: ${choice.reason}`,
      t: Date.now(),
    }),
  }).catch(e => console.error('Action log failed', e));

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
