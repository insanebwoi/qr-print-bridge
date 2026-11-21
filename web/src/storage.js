const fs = require('fs');
const path = require('path');
const config = require('./config');

/**
 * Where uploaded and print-ready PDFs live while a job is in progress.
 *  - On Vercel (BLOB_READ_WRITE_TOKEN set): a private Vercel Blob store.
 *  - Locally: files under data/jobs/<job id>/.
 * Customers never get a link to these files; only the server reads them.
 */
const useBlob = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const access = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
const blobPath = (jobId, name) => `jobs/${jobId}/${name}`;
const localDir = (jobId) => path.join(config.dataDir, 'jobs', jobId);

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

const blobStore = {
  async put(jobId, name, buf) {
    const { put } = require('@vercel/blob');
    await put(blobPath(jobId, name), buf, {
      access, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/pdf',
    });
  },
  async get(jobId, name) {
    const { get } = require('@vercel/blob');
    try {
      const r = await get(blobPath(jobId, name), { access, useCache: false });
      if (!r || r.statusCode !== 200 || !r.stream) return null;
      return streamToBuffer(r.stream);
    } catch (e) {
      if (e?.name === 'BlobNotFoundError') return null;
      throw e;
    }
  },
  async removeJob(jobId) {
    const { del } = require('@vercel/blob');
    await del([blobPath(jobId, 'source.pdf'), blobPath(jobId, 'print.pdf')]).catch(() => {});
  },
};

const diskStore = {
  async put(jobId, name, buf) {
    fs.mkdirSync(localDir(jobId), { recursive: true });
    fs.writeFileSync(path.join(localDir(jobId), name), buf);
  },
  async get(jobId, name) {
    const f = path.join(localDir(jobId), name);
    return fs.existsSync(f) ? fs.readFileSync(f) : null;
  },
  async removeJob(jobId) {
    fs.rmSync(localDir(jobId), { recursive: true, force: true });
  },
};

module.exports = { ...(useBlob ? blobStore : diskStore), kind: useBlob ? 'vercel-blob' : 'disk' };
