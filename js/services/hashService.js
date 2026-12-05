/**
 * Cálculo de huellas SHA-256 en un Web Worker (con alternativa en el hilo principal).
 */
import { digestBlob } from '../core/hash.js';

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker !== null) return worker;
  try {
    worker = new Worker(new URL('../workers/hashWorker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { id, type } = e.data || {};
      const job = pending.get(id);
      if (!job) return;
      if (type === 'progress') job.onProgress?.(e.data.done, e.data.total);
      else if (type === 'done') { pending.delete(id); job.resolve(e.data.result); }
      else if (type === 'error') { pending.delete(id); job.reject(new Error(e.data.message)); }
    };
    worker.onerror = (e) => {
      console.warn('[hash] worker no disponible, se usa el hilo principal', e.message);
      for (const job of pending.values()) job.fallback();
      pending.clear();
      worker.terminate();
      worker = false;
    };
  } catch {
    worker = false;
  }
  return worker;
}

/**
 * @returns {Promise<{sha256:string, size:number}>}
 */
export function hashBlob(blob, onProgress) {
  const w = getWorker();
  if (!w) return digestBlob(blob, onProgress);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const fallback = () => digestBlob(blob, onProgress).then(resolve, reject);
    pending.set(id, { resolve, reject, onProgress, fallback });
    w.postMessage({ id, blob });
  });
}
