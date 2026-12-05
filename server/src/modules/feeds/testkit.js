// Helpers for tests of the feed routes. Not used by the application.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** A fixture file as a Buffer. */
export const fixture = (name) => fs.readFileSync(path.join(dir, name));
/** A fixture as text with replacements applied: fixtureWith('NAVAll.txt', ['152.4310', '153.0000']). */
export const fixtureWith = (name, ...pairs) => Buffer.from(pairs.reduce((text, [from, to]) => text.split(from).join(to), fixture(name).toString()));

/** A zip archive of the given files: zipOf('a.csv', bufferA, 'b.csv', bufferB). Deflated; checksums are left at zero. */
export function zipOf(...parts) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const name = Buffer.from(parts[i]);
    const data = zlib.deflateRawSync(parts[i + 1]);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(parts[i + 1].length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(parts[i + 1].length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(entry, name);
    offset += 30 + name.length + data.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length / 2, 8);
  end.writeUInt16LE(parts.length / 2, 10);
  end.writeUInt32LE(dirBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBytes, end]);
}

/** Upload a file as a feed run with the given client (from loginAs / api in test/helpers.js). */
export function uploadFeed(client, feed, content, { fileName = 'file.csv', options, profileId } = {}) {
  let r = client.raw().post('/api/feeds/runs').set('Authorization', `Bearer ${client.token}`);
  if (feed) r = r.field('feed_code', feed);
  if (profileId) r = r.field('profile_id', String(profileId));
  if (options) r = r.field('options', JSON.stringify(options));
  return r.attach('file', Buffer.isBuffer(content) ? content : Buffer.from(content), fileName);
}

/** Every item of a run (optionally of some statuses), in file order. */
export async function itemsOf(client, runId, status) {
  const res = await client.get(`/api/feeds/runs/${runId}/items`, { pageSize: 500, ...(status ? { status } : {}) });
  return res.body.rows;
}
