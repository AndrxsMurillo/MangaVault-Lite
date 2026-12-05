/**
 * S3 SIMULADO para pruebas (no se despliega). Implementa el mismo puerto que
 * src/adapters/aws.mjs: getObject, putObject (con escrituras condicionales If-Match /
 * If-None-Match y su 412 Precondition Failed, como S3), head, getRange, copy,
 * listVersions y deleteVersions. Admite versionado e inyección de fallos.
 */
import { createHash, randomUUID } from 'node:crypto';

const tick = () => new Promise((r) => setImmediate(r));

export class FakeS3 {
  constructor({ versioning = false, now = () => Date.now() } = {}) {
    this.versioning = versioning;
    this.now = now;
    this.store = new Map(); // key -> [{ versionId, body, contentType, checksumSha256, deleteMarker, lastModified }]
    this.faults = [];
    this.ops = [];
  }

  failNext(op, error = Object.assign(new Error('Fallo simulado de S3'), { name: 'InternalError' }), match = () => true, times = 1) {
    this.faults.push({ op, error, match, times });
  }

  #maybeFail(op, arg) {
    this.ops.push(op);
    const f = this.faults.find((x) => x.op === op && x.times > 0 && x.match(arg));
    if (f) { f.times--; throw f.error; }
  }

  #current(key) {
    const v = this.store.get(key);
    const top = v?.at(-1);
    return top && !top.deleteMarker ? top : null;
  }

  async putObject(key, body, { contentType = 'application/octet-stream', checksumSha256, ifMatch, ifNoneMatch } = {}) {
    await tick(); this.#maybeFail('put', key);
    const buf = Buffer.from(body);
    const cur = this.#current(key);
    if ((ifNoneMatch === '*' && cur) || (ifMatch !== undefined && (!cur || cur.etag !== ifMatch))) {
      this.preconditionFailures = (this.preconditionFailures ?? 0) + 1;
      const e = new Error('At least one of the pre-conditions you specified did not hold');
      e.name = 'PreconditionFailed'; e.status = 412; throw e;
    }
    const actual = createHash('sha256').update(buf).digest('base64');
    if (checksumSha256 && checksumSha256 !== actual) {
      const e = new Error('The SHA256 you specified did not match the calculated checksum.');
      e.name = 'BadDigest'; e.status = 400; throw e;
    }
    const entry = { etag: `"${createHash('md5').update(buf).update(randomUUID()).digest('hex')}"`, versionId: this.versioning ? randomUUID() : 'null', body: buf, contentType, checksumSha256: checksumSha256 ? actual : undefined, deleteMarker: false, lastModified: this.now() };
    if (this.versioning) this.store.set(key, [...(this.store.get(key) ?? []), entry]);
    else this.store.set(key, [entry]);
    return { versionId: entry.versionId, etag: entry.etag };
  }

  async getObject(key) {
    await tick(); this.#maybeFail('get', key);
    const o = this.#current(key);
    return o ? { body: Buffer.from(o.body), etag: o.etag } : null;
  }

  async head(key) {
    await tick(); this.#maybeFail('head', key);
    const o = this.#current(key);
    return o ? { size: o.body.length, checksumSha256: o.checksumSha256, contentType: o.contentType, lastModified: o.lastModified, etag: o.etag } : null;
  }

  async getRange(key, start, end) {
    await tick(); this.#maybeFail('getRange', key);
    const o = this.#current(key);
    if (!o) return null;
    return o.body.subarray(start, Math.min(end + 1, o.body.length));
  }

  /** CopyObject con recálculo de SHA-256 en el destino (ChecksumAlgorithm=SHA256). */
  async copy(src, dst) {
    await tick(); this.#maybeFail('copy', { src, dst });
    const o = this.#current(src);
    if (!o) { const e = new Error('NoSuchKey'); e.name = 'NoSuchKey'; throw e; }
    return this.putObject(dst, o.body, { contentType: o.contentType, checksumSha256: createHash('sha256').update(o.body).digest('base64') });
  }

  /** Todas las versiones y marcadores de borrado bajo un prefijo. */
  async listVersions(prefix) {
    await tick(); this.#maybeFail('list', prefix);
    const out = [];
    for (const [key, versions] of this.store) {
      if (!key.startsWith(prefix)) continue;
      for (const v of versions) out.push({ key, versionId: v.versionId, deleteMarker: v.deleteMarker, size: v.body?.length ?? 0, lastModified: v.lastModified });
    }
    return out;
  }

  /** Borrado definitivo de versiones concretas (DeleteObjects con versionId). */
  async deleteVersions(entries) {
    await tick(); this.#maybeFail('delete', entries);
    for (const { key, versionId } of entries) {
      const vs = this.store.get(key);
      if (!vs) continue;
      const rest = vs.filter((v) => v.versionId !== versionId);
      if (rest.length) this.store.set(key, rest); else this.store.delete(key);
    }
    return { deleted: entries.length };
  }

  /** Borrado "simple" (sin versionId): con versionado deja un marcador, como S3. */
  async deleteSimple(key) {
    await tick();
    if (this.versioning) {
      this.store.set(key, [...(this.store.get(key) ?? []), { versionId: randomUUID(), deleteMarker: true, lastModified: this.now() }]);
    } else this.store.delete(key);
  }

  /** Utilidad de pruebas. */
  keys(prefix = '') { return [...this.store.keys()].filter((k) => k.startsWith(prefix)); }
  totalBytes(prefix = '') {
    let n = 0;
    for (const [k, vs] of this.store) if (k.startsWith(prefix)) for (const v of vs) n += v.body?.length ?? 0;
    return n;
  }
}
