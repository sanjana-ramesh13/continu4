// uploader.js: handles the TUS upload lifecycle (create, resume, patch chunks) and checkpoint posting.
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';
import {setTask, setConfirmed} from './metrics.js';

const STALL_MS = 8000;     // restart if no progress for this long
const RESTART_MS = 3000;   // wait before a restart, so the network can settle

let stallTimer = null;
let restartPending = false; // only one restart may be scheduled at a time

/**
 * Start uploading the selected file.
 * @param {File} file - the file object from the file input.
 * @param {string} priority - "priority" or "normal".
 * @param {number} deadlineMs - deadline expressed as epoch milliseconds.
 */
export async function startUpload(file, priority, deadlineMs) {
  const metadata = {
    filename: file.name,
    filetype: file.type || 'application/octet-stream',
    priority,
    deadline_epoch_ms: deadlineMs,
  };

  setTask(file.size, deadlineMs);
  setConfirmed(0);
  restartPending = false;

  // Schedules exactly one restart. Further calls are ignored until it runs.
  function scheduleRestart(reason) {
    if (restartPending) return;
    restartPending = true;
    console.warn(`Restarting upload in ${RESTART_MS / 1000}s: ${reason}`);
    setTimeout(() => {
      restartPending = false;
      upload.start();
      armStallTimer();
    }, RESTART_MS);
  }

  // Resets the stall timer every time progress moves.
  function armStallTimer() {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => scheduleRestart('no progress for 8 seconds'), STALL_MS);
  }

  const upload = new Upload(file, {
    endpoint: 'http://localhost:1081/files/',
    chunkSize: CHUNK_SIZE,
    metadata,
    retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
    onError: err => {
      console.error('Upload error:', err);
      scheduleRestart('upload error');
    },
    onProgress: (bytesUploaded, bytesTotal) => {
      setConfirmed(bytesUploaded);
      armStallTimer();
      console.log(`Uploaded ${bytesUploaded}/${bytesTotal}`);
    },
    onSuccess: () => {
      clearTimeout(stallTimer);
      restartPending = false;
      console.log('Upload complete');
    },
    onChunkComplete: async (chunkSize, bytesUploaded, totalSize) => {
      const offset = bytesUploaded - chunkSize;
      const chunk = file.slice(offset, bytesUploaded);
      const arrayBuf = await chunk.arrayBuffer();
      const hash = await computeChunkHash(new Uint8Array(arrayBuf));
      fetch('http://localhost:8000/checkpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offset, sha256: hash }),
      })
        .then(r => r.json())
        .then(res => console.log('Checkpoint stored', res))
        .catch(e => console.error('Checkpoint error', e));
    },
    onShouldRetry: (error, retryAttempt, options) => {
      const status = error.originalResponse ? error.originalResponse.getStatus() : null;
      if (status === null) return true;
      if (status === 429) return true;
      if (status >= 500 && status <= 599) return true;
      return false;
    },
  });

  armStallTimer();
  upload.start();
}

// Export a convenience function for the UI.
export function bindUI() {
  const fileInput = document.getElementById('fileInput');
  const prioritySelect = document.getElementById('prioritySelect');
  const deadlineInput = document.getElementById('deadlineInput');
  const startBtn = document.getElementById('startBtn');

  startBtn.addEventListener('click', () => {
    const file = fileInput.files[0];
    if (!file) { alert('Select a file first'); return; }
    const priority = prioritySelect.value;
    const deadlineMs = Number(deadlineInput.value);
    startUpload(file, priority, deadlineMs);
  });
}

bindUI();
