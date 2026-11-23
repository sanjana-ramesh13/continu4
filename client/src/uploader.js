// uploader.js – handles the TUS upload lifecycle (create, resume, patch chunks) and checkpoint posting.
import {TusUpload, Upload} from 'tus-js-client';
import {CHUNK_SIZE, computeChunkHash} from './utils.js';

/**
 * Start uploading the selected file.
 * @param {File} file – the file object from the file input.
 * @param {string} priority – "priority" or "normal".
 * @param {number} deadlineMs – deadline expressed as epoch milliseconds.
 */
export async function startUpload(file, priority, deadlineMs) {
  // Build metadata required by the server (CONTRACT.md)
  const metadata = {
    filename: file.name,
    filetype: file.type || 'application/octet-stream',
    priority,
    deadline_epoch_ms: deadlineMs,
  };

  // --- Step 1: POST to create the upload (tusd) ---
  const upload = new Upload(file, {
    endpoint: 'http://localhost:1081/files/',
    chunkSize: CHUNK_SIZE,
    metadata,
    // tus-js-client automatically performs POST then PATCH.
    onError: err => console.error('Upload error:', err),
    onProgress: (bytesUploaded, bytesTotal) => console.log(`Uploaded ${bytesUploaded}/${bytesTotal}`),
    onSuccess: () => console.log('Upload complete'),
    // Hook after each successful PATCH request to post a checkpoint.
    onChunkComplete: async (chunkSize, bytesUploaded, totalSize) => {
      // Determine the offset for the just‑uploaded chunk.
      const offset = bytesUploaded - chunkSize;
      // Slice the chunk bytes from the original file.
      const chunk = file.slice(offset, bytesUploaded);
      const arrayBuf = await chunk.arrayBuffer();
      const hash = await computeChunkHash(new Uint8Array(arrayBuf));
      // POST checkpoint to FastAPI.
      fetch('http://localhost:8000/checkpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offset, sha256: hash }),
      })
        .then(r => r.json())
        .then(res => console.log('Checkpoint stored', res))
        .catch(e => console.error('Checkpoint error', e));
    },
    // Hook for resume – tus-js-client handles HEAD internally, but we expose a method.
    onRetry: async (attempt, error) => {
      console.warn(`Retry ${attempt} after error:`, error);
    },
  });

  // Start the upload (tus-js-client will call POST, then PATCH repeatedly).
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

// Automatically bind UI when the module loads.
bindUI();
