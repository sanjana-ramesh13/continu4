// utils.js – helper utilities for the uploader.
// Provides a constant CHUNK_SIZE and a function to compute the SHA‑256 hash of a Uint8Array chunk.
export const CHUNK_SIZE = 256 * 1024; // 256 KB per chunk

/**
 * Compute SHA‑256 of the given Uint8Array and return the hex string.
 * @param {Uint8Array} data – the raw bytes of the chunk.
 * @returns {Promise<string>} hex‑encoded SHA‑256 hash.
 */
export async function computeChunkHash(data) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
