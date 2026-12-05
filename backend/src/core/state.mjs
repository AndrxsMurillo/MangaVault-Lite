/**
 * Estado de la biblioteca de un usuario en UN objeto JSON privado de S3:
 *   state/<sub>.json
 *
 * Sustituye a DynamoDB. Las modificaciones son atómicas gracias a las escrituras
 * condicionales de S3 (compare-and-swap):
 *   - crear:      PutObject con  If-None-Match: *     (falla con 412 si ya existe)
 *   - modificar:  PutObject con  If-Match: <ETag leído> (falla con 412 si otro lo cambió)
 * Ante un 412/409 se relee el estado y se vuelve a aplicar el cambio (reintento con espera
 * aleatoria). Así dos peticiones simultáneas nunca pierden cambios ni superan la cuota.
 *
 * Forma del estado (versión 1):
 *   { v: 1, volumes: { <id>: Volume }, uploads: { <uploadId>: Upload }, revoked: { <jti>: expSeg },
 *     series: { <clave del manga>: { status: 'complete'|'ongoing'|'paused', updatedAt } } }
 *   Volume = { id, series, volumeNumber, title, fileName, size, sha256, state: 'active'|'deleting',
 *              pdf: { key, size, sha256 }, cover: { key, size, sha256 } | null, createdAt, updatedAt,
 *              readAt: número|null (marcado como leído), downloadedAt: número|null (última descarga) }
 *   Upload = { uploadId, volumeId, meta, pdf: { size, sha256, stagingKey }, cover: {…} | null,
 *              createdAt, expiresAt }
 */

export class Conflict extends Error {
  constructor() { super('El estado cambió durante la operación'); this.name = 'StateConflict'; }
}

const isPrecondition = (e) => e?.name === 'PreconditionFailed' || e?.status === 412 || e?.$metadata?.httpStatusCode === 412
  || e?.name === 'ConditionalRequestConflict' || e?.status === 409 || e?.$metadata?.httpStatusCode === 409;

export const emptyState = () => ({ v: 1, volumes: {}, uploads: {}, revoked: {}, series: {} });

export class StateStore {
  /**
   * @param {object} s3  puerto S3 con getObject(key) → {body, etag}|null y
   *                     putObject(key, body, { contentType, ifMatch, ifNoneMatch })
   */
  constructor(s3, { maxAttempts = 25, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.s3 = s3;
    this.maxAttempts = maxAttempts;
    this.sleep = sleep;
  }

  key(sub) { return `state/${sub}.json`; }

  async read(sub) {
    const o = await this.s3.getObject(this.key(sub));
    if (!o) return { state: emptyState(), etag: null };
    const state = JSON.parse(Buffer.from(o.body).toString('utf8'));
    if (state?.v !== 1) throw new Error('Versión de estado desconocida');
    return { state, etag: o.etag };
  }

  /**
   * Aplica `fn(state)` de forma atómica. `fn` modifica el estado y devuelve un resultado;
   * si devuelve { noWrite: true, … } no se escribe nada. Puede lanzar errores de negocio,
   * que se propagan sin reintentar.
   */
  async update(sub, fn) {
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const { state, etag } = await this.read(sub);
      const result = await fn(state);
      if (result?.noWrite) return result;
      try {
        await this.s3.putObject(this.key(sub), Buffer.from(JSON.stringify(state)), {
          contentType: 'application/json',
          ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
        });
        return result;
      } catch (e) {
        if (!isPrecondition(e)) throw e;
        await this.sleep(Math.floor(Math.random() * Math.min(200, 5 * 2 ** attempt)));
      }
    }
    throw new Conflict();
  }
}

/** Bytes que cuentan para la cuota: archivos guardados (también los que se están borrando) + reservas vigentes. */
export function usage(state, now) {
  let used = 0;
  let reserved = 0;
  for (const v of Object.values(state.volumes)) used += (v.pdf?.size ?? 0) + (v.cover?.size ?? 0);
  for (const u of Object.values(state.uploads)) {
    if (u.expiresAt > now) reserved += u.pdf.size + (u.cover?.size ?? 0);
  }
  return { used, reserved };
}
