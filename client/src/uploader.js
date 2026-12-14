// uploader.js: splits the file into head, priority and tail parts, uploads the
// priority part first, then joins all three on the server (tus concatenation).
// Each part posts checkpoints and restarts after an outage (single-restart guard).
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';
import {setTask, setConfirmed} from './metrics.js';

const ENDPOINT = 'http://localhost:1081/files/';
const STALL_MS = 8000;     // restart a part if no progress for this long
const RESTART_MS = 3000;   // wait before a restart, so the network can settle

/**
 * Upload one byte range as a tus partial upload, with checkpoints and a
 * single-restart stall guard. Resolves with the URL of the finished part.
 */
function uploadPart(blob, metadata, label, fileOffset) {
  return new Promise((resolve, reject) => {
    let stallTimer = null;
    let restartPending = false;

    // Only one restart may be pending at a time.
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

    // Reset the stall timer every time progress moves.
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
        setConfirmed(fileOffset + sent);
        armStallTimer();
        console.log(`[${label}] Uploaded ${sent}/${total}`);
      },
      onSuccess: () => {
        clearTimeout(stallTimer);
        restartPending = false;
        resolve(part.url);
      },
      onChunkComplete: async (chunkSize, bytesUploaded) => {
        // Hash the chunk that just completed, relative to this part.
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

  // Each part keeps its byte position in the original file (fileOffset).
  const parts = [
    { label: 'priority', blob: file.slice(start, end), fileOffset: start },
    { label: 'head', blob: file.slice(0, start), fileOffset: 0 },
    { label: 'tail', blob: file.slice(end, size), fileOffset: end },
  ].filter(p => p.blob.size > 0);

  // Upload the priority part first, then head and tail.
  const urls = {};
  for (const p of parts) {
    console.log(`Starting ${p.label} part: ${p.blob.size} bytes`);
    urls[p.label] = await uploadPart(p.blob, metadata, p.label, p.fileOffset);
  }

  // Join the parts in their original order: head, priority, tail.
  const order = ['head', 'priority', 'tail'].filter(k => urls[k]);
  console.log('Joining parts in order:', order);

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

// Export a convenience function for the UI.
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
