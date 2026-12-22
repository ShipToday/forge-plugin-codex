'use strict';

// Idle rollouts can be replaced by .jsonl.zst between checkpoints.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// A partial frame yields whole blocks. A small compressed prefix can also
// expand to many MiB. Back off to fewer blocks if that exceeds the probe cap.
function decodeHeader(input, complete, limit) {
  let low = 0;
  let high = input.length;
  let end = high;
  while (end > low) {
    try {
      const output = zlib.zstdDecompressSync(input.subarray(0, end), { maxOutputLength: 4 * limit });
      const newline = output.indexOf(10);
      if (newline >= 0 || (complete && end === input.length)) {
        const length = newline < 0 ? output.length : newline;
        if (length > limit) throw new Error('Oversized rollout header');
        return JSON.parse(output.toString('utf8', 0, length));
      }
      low = end;
    } catch (err) {
      if (err.code !== 'ERR_BUFFER_TOO_LARGE') throw err;
      high = end;
    }
    end = Math.floor((low + high) / 2);
  }
  return null;
}

function decompress(file, limit, headerOnly = false) {
  if (!zlib.zstdDecompressSync) return null;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (!size || (!headerOnly && size > limit)) return null;
    const input = Buffer.allocUnsafe(Math.min(size, limit));
    let used = 0;
    while (used < input.length) {
      const length = Math.min(input.length - used, headerOnly ? 65536 : size);
      const n = fs.readSync(fd, input, used, length, used);
      if (!n) return null;
      used += n;
      if (headerOnly) {
        const header = decodeHeader(input.subarray(0, used), used === size, limit);
        if (header) return header;
      }
    }
    if (headerOnly) return null;
    return zlib.zstdDecompressSync(input, { maxOutputLength: limit }).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Older Node versions cannot decode zstd. Carry forward only the measured
// contribution of the specific file that was compressed. Otherwise a drop
// below the server's high-water mark masks new spend on the same model.
function cachePath(root, file) {
  const key = crypto.createHash('sha256').update(path.resolve(file).replace(/\.zst$/, '')).digest('hex');
  // Earlier snapshots could include copied parent turns.
  return path.join(root, '..', 'cache', 'forge-token-usage-v2', key + '.json');
}

function cachedAgent(root, file) {
  try {
    const name = cachePath(root, file);
    if (fs.statSync(name).size > 4096) return null;
    const { id, parent, snapshot, stamp, baseline, failedLimit } = JSON.parse(fs.readFileSync(name, 'utf8'));
    if (typeof id !== 'string' || !id || typeof parent !== 'string' || !parent) return null;
    if (snapshot === null && Number.isSafeInteger(failedLimit)) return { id, parent, file, stamp, failedLimit };
    if (typeof snapshot?.modelName !== 'string' || !snapshot.modelName ||
        !['input', 'cacheRead', 'cacheCreation5m', 'output'].every(k =>
          Number.isSafeInteger(snapshot[k]) && snapshot[k] >= 0)) return null;
    return { id, parent, file, snapshot, stamp, baseline, failedLimit };
  } catch { return null; }
}

// A large tree can exceed one checkpoint's expansion budget. Reuse verified
// immutable frames so later checkpoints can spend that budget on the rest.
function compressedMember(root, entry, budget) {
  const cached = cachedAgent(root, entry.file);
  const matches = cached?.id === entry.id && cached.parent === entry.parent;
  const snapshot = matches ? cached.snapshot || null : null;
  const stat = fs.statSync(entry.file);
  const stamp = [stat.size, stat.mtimeMs, stat.ctimeMs].join('-');
  const limit = Math.min(budget.remaining, budget.perFile);
  if (matches && cached.stamp === stamp && (!cached.failedLimit || cached.failedLimit >= limit)) return { snapshot };
  if (!limit || stat.size > limit) return { snapshot };
  budget.remaining -= limit;
  try {
    const raw = decompress(entry.file, limit);
    if (!raw) return { snapshot };
    budget.remaining += limit - Math.max(stat.size, Buffer.byteLength(raw));
    return { raw, stamp };
  } catch (err) {
    // The decoder already spent this budget. Skip the same failed expansion
    // on later checkpoints unless the file changes or more room is available.
    if (err.code === 'ERR_BUFFER_TOO_LARGE') {
      rememberAgent(root, entry, snapshot, stamp, cached?.baseline, limit);
    }
    return { snapshot };
  }
}

function rememberAgent(root, { id, parent, file }, snapshot, stamp, baseline, failedLimit) {
  if (!parent || (!snapshot?.modelName && !failedLimit)) return;
  try {
    const name = cachePath(root, file);
    const data = JSON.stringify({ id, parent, snapshot, stamp, baseline, failedLimit });
    if (Buffer.byteLength(data) > 4096) return;
    const previous = cachedAgent(root, file);
    if (previous?.id === id && previous.parent === parent && previous.stamp === stamp &&
        previous.failedLimit === failedLimit &&
        JSON.stringify(previous.baseline) === JSON.stringify(baseline) &&
        JSON.stringify(previous.snapshot) === JSON.stringify(snapshot)) return;
    fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
    const temp = name + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temp, name); }
    catch { fs.unlinkSync(temp); }
  } catch { /* A read-only cache must never prevent capture. */ }
}

module.exports = { decompress, cachedAgent, rememberAgent, compressedMember };
