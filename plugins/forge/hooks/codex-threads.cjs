'use strict';

// Discover thread relationships only for token capture. Activity and command
// verification must keep using the calling thread's original transcript.
const fs = require('fs');
const path = require('path');
const { decompress, cachedAgent } = require('./codex-compression.cjs');

const HEADER_LIMIT = 256 * 1024;
const MAX_CANDIDATES = 2048;

function readHeader(file, buffer) {
  if (file.endsWith('.zst')) return decompress(file, HEADER_LIMIT, true);
  const fd = fs.openSync(file, 'r');
  try {
    let used = 0;
    while (used < buffer.length) {
      const n = fs.readSync(fd, buffer, used, Math.min(16384, buffer.length - used), used);
      if (!n) break;
      const newline = buffer.subarray(used, used + n).indexOf(10);
      if (newline !== -1) return JSON.parse(buffer.toString('utf8', 0, used + newline));
      used += n;
    }
    return JSON.parse(buffer.toString('utf8', 0, used));
  } finally {
    fs.closeSync(fd);
  }
}

function thread(record, file) {
  if (record?.type !== 'session_meta') return null;
  const meta = record.payload;
  if (typeof meta?.id !== 'string' || !meta.id) return null;
  // Only explicit thread spawns count. Automatic reviews can also carry a
  // top-level parent ID and the same session ID as the main thread.
  const sub = meta.source?.subagent;
  const parent = sub?.thread_spawn?.parent_thread_id;
  if (sub && !(typeof parent === 'string' && parent)) return null;
  return { id: meta.id, parent, file, fork: !!(parent && meta.forked_from_id) };
}

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
}

// Newest first. A resumed parent can have children months after it started.
// Helpers and continuation segments can have relatives in older folders.
function* candidates(dir, earliest, depth = 0) {
  const names = entries(dir).filter(e => depth === 3
    ? e.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/.test(e.name)
    : e.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(e.name));
  for (const name of names.map(e => e.name).sort().reverse()) {
    if (earliest && depth < 3 && name < earliest[depth]) break;
    const file = path.join(dir, name);
    if (depth === 3) yield file;
    else yield* candidates(file, earliest && name === earliest[depth] ? earliest : null, depth + 1);
  }
}

// Resolve ancestry by thread ID, independent of directory or file order.
// The root session ID alone cannot distinguish siblings or identify forks.
function sessionThreads(resolved, sessionsRoot) {
  const ownFile = resolved.rolloutPath;
  if (!ownFile) return [];
  const buffer = Buffer.allocUnsafe(HEADER_LIMIT);
  const header = resolved.truncated ? readHeader(ownFile, buffer) : resolved.records[0];
  if (header?.type === 'session_meta' && header.payload?.source?.subagent?.other === 'guardian') return null;
  const own = thread(header, ownFile);
  if (!own) return [];
  const relative = path.relative(sessionsRoot, path.dirname(ownFile));
  const segment = header.payload.history_base || /_[\da-f-]+\.jsonl$/i.test(path.basename(ownFile));
  const earliest = !own.parent && !segment && /^\d{4}[\\/]\d{2}[\\/]\d{2}$/.test(relative)
    ? relative.split(path.sep) : null;
  const threads = new Map([[own.id, own]]);
  const children = new Map();
  let remaining = MAX_CANDIDATES;
  for (const file of candidates(sessionsRoot, earliest)) {
    if (file === ownFile) continue;
    if (remaining-- <= 0) break;
    let entry;
    try { entry = thread(readHeader(file, buffer), file); }
    catch { /* Missing, partial, oversized or unreadable header. */ }
    if (!entry && file.endsWith('.zst')) entry = cachedAgent(sessionsRoot, file);
    if (!entry) continue;
    const previous = threads.get(entry.id);
    // Prefer a live rollout over its compressed twin during rotation.
    if (!previous || (previous !== own && previous.file === file + '.zst')) threads.set(entry.id, entry);
  }
  for (const entry of threads.values()) {
    if (!entry.parent) continue;
    if (!children.has(entry.parent)) children.set(entry.parent, []);
    children.get(entry.parent).push(entry);
  }
  // Follow the caller's ancestry before walking down from the root. An
  // orphan cannot prove which session its subtree belongs to.
  let root = own;
  const seen = new Set();
  while (root.parent) {
    if (seen.has(root.id) || !threads.has(root.parent)) return [own];
    seen.add(root.id);
    root = threads.get(root.parent);
  }
  const members = [root];
  for (const entry of members) {
    for (const child of children.get(entry.id) || []) members.push(child);
  }
  return members;
}

module.exports = { sessionThreads };
