// Helpers for tests that drive the import routes. Not used by the application.
import { stringify } from 'csv-stringify/sync';

/** CSV text from an array of arrays (the first is the heading row). */
export const csvOf = (lines, options) => stringify(lines, options);

/** Upload a file to a multipart import route as the given client (from loginAs / api in test/helpers.js). */
export function sendFile(client, url, { template, content, fileName = 'file.csv', mapping, mappingId, options } = {}) {
  let r = client.raw().post(url).set('Authorization', `Bearer ${client.token}`).field('template_code', template);
  if (mapping) r = r.field('mapping', JSON.stringify(mapping));
  if (mappingId) r = r.field('mapping_id', String(mappingId));
  if (options) r = r.field('options', JSON.stringify(options));
  return r.attach('file', Buffer.isBuffer(content) ? content : Buffer.from(content), fileName);
}

export const uploadBatch = (client, template, content, extra = {}) => sendFile(client, '/api/imports/batches', { template, content, ...extra });

/** Every row of a batch, in file order. */
export async function rowsOf(client, batchId, status) {
  const res = await client.get(`/api/imports/batches/${batchId}/rows`, { pageSize: 500, ...(status ? { status } : {}) });
  return res.body.rows;
}

/** Upload, then take the batch through submit, approve (by `checker`) and post. Returns the final batch. */
export async function loadApproved(client, checker, template, content, extra = {}) {
  const up = await uploadBatch(client, template, content, extra);
  if (up.status !== 201) throw new Error(`Upload failed: ${up.status} ${JSON.stringify(up.body)}`);
  const id = up.body.id;
  for (const [who, step] of [[client, 'submit'], [checker, 'approve'], [client, 'post']]) {
    const res = await who.post(`/api/imports/batches/${id}/${step}`);
    if (res.status !== 200) throw new Error(`${step} failed: ${res.status} ${JSON.stringify(res.body)}`);
    if (step === 'post') return res.body;
  }
  return null;
}

/**
 * Delete a batch as `maker`. A batch that was never posted is discarded at once. A posted one needs a second
 * approver: the request is made by `maker` and approved by `checker`. Returns { status, body } like a response:
 * the deleted batch (with `undone`) on success, the error body otherwise.
 */
export async function removeBatch(maker, checker, batchId, reason = 'Loaded by mistake') {
  const asked = await maker.post(`/api/imports/batches/${batchId}/delete`, { reason });
  if (asked.status !== 202) return asked;
  const decided = await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
  return { status: decided.status, body: decided.status === 200 ? decided.body.result : decided.body };
}
