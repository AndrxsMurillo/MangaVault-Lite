/**
 * Worker de huellas: calcula el SHA-256 de un Blob por trozos,
 * fuera del hilo principal para no bloquear la interfaz.
 */
import { digestBlob } from '../core/hash.js';

self.onmessage = async (event) => {
  const { id, blob } = event.data || {};
  if (!(blob instanceof Blob)) {
    self.postMessage({ id, type: 'error', message: 'Entrada no válida' });
    return;
  }
  try {
    let last = 0;
    const result = await digestBlob(blob, (done, total) => {
      const now = Date.now();
      if (now - last > 100 || done === total) {
        last = now;
        self.postMessage({ id, type: 'progress', done, total });
      }
    });
    self.postMessage({ id, type: 'done', result });
  } catch (err) {
    self.postMessage({ id, type: 'error', message: err?.message || String(err) });
  }
};
