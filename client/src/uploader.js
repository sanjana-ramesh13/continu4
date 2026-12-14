// uploader.js: splits the file into head, priority and tail parts, uploads the
// priority part first, then joins all three on the server (tus concatenation).
import {Upload} from 'tus-js-client';
import {CHUNK_SIZE} from './utils.js';
import {setTask, setConfirmed} from './metrics.js';

const ENDPOINT = 'http://localhost:1081/files/';

/**
 * Upload one byte range as a tus partial upload.
 * Resolves with the URL of the finished part.
 */
function uploadPart(blob, metadata, label) {
  return new Promise((resolve, reject) => {
    const part = new Upload(blob, {
      endpoint: ENDPOINT,
      headers: { 'Upload-Concat': 'partial' },
      chunkSize: CHUNK_SIZE,
      metadata: { ...metadata, part: label },
      retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
      onError: err => reject(err),
      onProgress: (sent, total) => {
        setConfirmed(sent);
        console.log(`[${label}] Uploaded ${sent}/${total}`);
      },
      onSuccess: () => resolve(part.url),
      onShouldRetry: (error) => {
        const status = error.originalResponse ? error.originalResponse.getStatus() : null;
        if (status === null) return true;
        if (status === 429) return true;
        return status >= 500 && status <= 599;
      },
    });
    part.start();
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

  const parts = [
    { label: 'priority', blob: file.slice(start, end) },
    { label: 'head', blob: file.slice(0, start) },
    { label: 'tail', blob: file.slice(end, size) },
  ].filter(p => p.blob.size > 0);

  // Upload the priority part first, then head and tail.
  const urls = {};
  for (const p of parts) {
    console.log(`Starting ${p.label} part: ${p.blob.size} bytes`);
    urls[p.label] = await uploadPart(p.blob, metadata, p.label);
  }

  // Join the parts in their original order: head, priority, tail.
  const order = ['head', 'priority', 'tail'].filter(k => urls[k]);
  console.log('Joining parts in order:', order, order.map(k => urls[k]));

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
