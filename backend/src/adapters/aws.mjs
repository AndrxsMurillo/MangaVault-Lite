/**
 * Adaptador REAL de S3 (sólo se carga dentro de Lambda). Es el único archivo del backend que
 * no se ejecuta en las pruebas; expone el mismo puerto que backend/testing/fakeS3.mjs.
 * Lite no usa DynamoDB: el estado se guarda en S3 con escrituras condicionales.
 */
export async function createS3Port({ region, bucket: Bucket }) {
  const sdk = await import('@aws-sdk/client-s3');
  const client = new sdk.S3Client({ region });
  const status = (e) => e?.$metadata?.httpStatusCode;
  const notFound = (e) => e?.name === 'NotFound' || e?.name === 'NoSuchKey' || status(e) === 404;

  return {
    async getObject(Key) {
      try {
        const r = await client.send(new sdk.GetObjectCommand({ Bucket, Key }));
        return { body: Buffer.from(await r.Body.transformToByteArray()), etag: r.ETag };
      } catch (e) { if (notFound(e)) return null; throw e; }
    },
    /** PutObject condicional: ifMatch (ETag) o ifNoneMatch ('*'). 412/409 → PreconditionFailed. */
    async putObject(Key, Body, { contentType, ifMatch, ifNoneMatch } = {}) {
      try {
        const r = await client.send(new sdk.PutObjectCommand({ Bucket, Key, Body, ContentType: contentType, IfMatch: ifMatch, IfNoneMatch: ifNoneMatch, ChecksumAlgorithm: 'SHA256' }));
        return { etag: r.ETag };
      } catch (e) {
        if (status(e) === 412 || status(e) === 409) throw Object.assign(new Error('Precondition failed'), { name: 'PreconditionFailed', status: 412 });
        throw e;
      }
    },
    async head(Key) {
      try {
        const r = await client.send(new sdk.HeadObjectCommand({ Bucket, Key, ChecksumMode: 'ENABLED' }));
        return { size: r.ContentLength, checksumSha256: r.ChecksumSHA256, contentType: r.ContentType, lastModified: r.LastModified?.getTime() };
      } catch (e) { if (notFound(e)) return null; throw e; }
    },
    async getRange(Key, start, end) {
      try {
        const r = await client.send(new sdk.GetObjectCommand({ Bucket, Key, Range: `bytes=${start}-${end}` }));
        return Buffer.from(await r.Body.transformToByteArray());
      } catch (e) { if (notFound(e)) return null; throw e; }
    },
    /** Copia en el servidor (≤ 5 GB) recalculando SHA-256 en el destino. */
    async copy(src, dst) {
      await client.send(new sdk.CopyObjectCommand({
        Bucket, Key: dst, CopySource: `${Bucket}/${src.split('/').map(encodeURIComponent).join('/')}`,
        ChecksumAlgorithm: 'SHA256', MetadataDirective: 'COPY',
      }));
    },
    async listVersions(Prefix) {
      const out = [];
      let KeyMarker, VersionIdMarker;
      do {
        const r = await client.send(new sdk.ListObjectVersionsCommand({ Bucket, Prefix, KeyMarker, VersionIdMarker }));
        for (const v of r.Versions ?? []) out.push({ key: v.Key, versionId: v.VersionId, size: v.Size, lastModified: v.LastModified?.getTime() });
        for (const m of r.DeleteMarkers ?? []) out.push({ key: m.Key, versionId: m.VersionId, size: 0, lastModified: m.LastModified?.getTime() });
        KeyMarker = r.IsTruncated ? r.NextKeyMarker : undefined;
        VersionIdMarker = r.IsTruncated ? r.NextVersionIdMarker : undefined;
      } while (KeyMarker);
      return out;
    },
    async deleteVersions(entries) {
      if (!entries.length) return { deleted: 0 };
      const r = await client.send(new sdk.DeleteObjectsCommand({
        Bucket, Delete: { Quiet: true, Objects: entries.map((e) => ({ Key: e.key, VersionId: e.versionId === 'null' ? undefined : e.versionId })) },
      }));
      if (r.Errors?.length) throw Object.assign(new Error(`No se pudieron borrar ${r.Errors.length} objetos`), { name: 'PartialDelete' });
      return { deleted: entries.length };
    },
  };
}
