// Allowlisted user-skill snapshots. Only user roots are read (~/.dsh/skills
// and ~/.agents/skills); project roots and built-in/plugin skills are never
// touched. Each skill is its own SyncHub item and carries a bounded snapshot
// of SKILL.md plus its bundle resources. Symlinks and oversized bundles are
// rejected instead of silently truncated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ItemSyncEngine } from './item_sync.mjs';

export const SKILL_SYNC_KEY_PREFIX = 'synchub/skills/';
export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_FILE_BYTES = 512 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_DEPTH = 8;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_FILE_RE = /^(?!\.)(?:[^\\/:*?"<>|\x00-\x1f]+\/?)+$/;
const SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

export function isValidSkillName(name) {
  return typeof name === 'string' && name.length <= 100 && SKILL_NAME_RE.test(name);
}

export function defaultSkillRoots({ dshHome, agentsHome } = {}) {
  const home = os.homedir();
  return [
    path.join(dshHome || path.join(home, '.dsh'), 'skills'),
    path.join(agentsHome || path.join(home, '.agents'), 'skills'),
  ];
}

function safeAbsoluteRoot(root) {
  return path.resolve(root);
}

function rawStat(filePath) {
  try { return fs.lstatSync(filePath); } catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; }
}

export function findLocalSkill(name, roots) {
  if (!isValidSkillName(name)) return null;
  for (const root of roots) {
    const base = safeAbsoluteRoot(root);
    const dir = path.join(base, name);
    const dirStat = rawStat(dir);
    if (dirStat?.isSymbolicLink?.()) continue;
    if (dirStat?.isDirectory?.()) {
      const entry = rawStat(path.join(dir, 'SKILL.md'));
      if (entry?.isFile?.() && !entry.isSymbolicLink?.()) return { root: base, format: 'dir', path: dir };
    }
    const flat = path.join(base, `${name}.md`);
    const fileStat = rawStat(flat);
    if (fileStat?.isFile?.() && !fileStat.isSymbolicLink?.()) return { root: base, format: 'flat', path: flat };
  }
  return null;
}

function fileEntry(relative, absolute) {
  const stat = rawStat(absolute);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new Error(`skill file is missing, not regular, or a symlink: ${relative}`);
  if (stat.size > MAX_SKILL_FILE_BYTES) throw new Error(`skill file is too large (${stat.size} > ${MAX_SKILL_FILE_BYTES}): ${relative}`);
  const buffer = fs.readFileSync(absolute);
  if (buffer.length > MAX_SKILL_FILE_BYTES) throw new Error(`skill file grew beyond ${MAX_SKILL_FILE_BYTES} bytes: ${relative}`);
  return { path: relative, size: buffer.length, sha256: sha256(buffer), content_b64: buffer.toString('base64') };
}

function collectDirectory(files, base, current = '', depth = 0, state = { bytes: 0 }) {
  if (depth > MAX_SKILL_DEPTH) throw new Error('skill directory is nested too deeply');
  const dir = path.join(base, ...current.split('/').filter(Boolean));
  const names = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    if (SKIP_NAMES.has(name)) continue;
    if (name.startsWith('.')) continue;
    const absolute = path.join(dir, name);
    const relative = current ? `${current}/${name}` : name;
    const stat = rawStat(absolute);
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new Error(`skill entry is a symlink: ${relative}`);
    if (stat.isDirectory()) { collectDirectory(files, base, relative, depth + 1, state); continue; }
    if (!stat.isFile()) continue;
    if (files.length >= MAX_SKILL_FILES) throw new Error(`skill has more than ${MAX_SKILL_FILES} files`);
    const entry = fileEntry(relative, absolute);
    state.bytes += entry.size;
    if (state.bytes > MAX_SKILL_TOTAL_BYTES) throw new Error(`skill exceeds ${MAX_SKILL_TOTAL_BYTES} raw bytes`);
    files.push(entry);
  }
}

export function readLocalSkillSnapshot(name, roots) {
  const found = findLocalSkill(name, roots);
  if (!found) return null;
  const files = [];
  if (found.format === 'dir') {
    const state = { bytes: 0 };
    collectDirectory(files, found.path, '', 0, state);
    if (!files.some(file => file.path === 'SKILL.md')) throw new Error(`skill "${name}" has no SKILL.md`);
  } else {
    const entry = fileEntry(`${name}.md`, found.path);
    if (entry.size > MAX_SKILL_TOTAL_BYTES) throw new Error(`skill exceeds ${MAX_SKILL_TOTAL_BYTES} raw bytes`);
    files.push(entry);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const snapshot = { v: 1, name, format: found.format, files };
  return { text: JSON.stringify(snapshot), snapshot, root: found.root };
}

function validateRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return false;
  if (value.includes('\\') || value.startsWith('/') || value.includes('\0')) return false;
  const parts = value.split('/');
  return parts.every(part => part && part !== '.' && part !== '..' && !part.startsWith('.')) && SKILL_FILE_RE.test(value);
}

export function parseSkillSnapshotText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) throw new Error('skill snapshot is too large');
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error('skill snapshot is not valid JSON'); }
  if (!raw || raw.v !== 1 || !isValidSkillName(raw.name) || !['dir', 'flat'].includes(raw.format)) throw new Error('invalid skill snapshot header');
  if (!Array.isArray(raw.files) || raw.files.length < 1 || raw.files.length > MAX_SKILL_FILES) throw new Error('invalid skill snapshot file list');
  const seen = new Set();
  const files = [];
  let total = 0;
  for (const item of raw.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid skill file record');
    if (!validateRelativePath(item.path) || seen.has(item.path)) throw new Error(`invalid or duplicate skill file path: ${String(item.path)}`);
    if (typeof item.content_b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.content_b64) || item.content_b64.length % 4 !== 0) throw new Error(`invalid base64 in skill file ${item.path}`);
    const buffer = Buffer.from(item.content_b64, 'base64');
    if (buffer.length > MAX_SKILL_FILE_BYTES) throw new Error(`skill file too large: ${item.path}`);
    total += buffer.length;
    if (total > MAX_SKILL_TOTAL_BYTES) throw new Error(`skill exceeds ${MAX_SKILL_TOTAL_BYTES} raw bytes`);
    if (typeof item.size !== 'number' || item.size !== buffer.length) throw new Error(`size mismatch in skill file ${item.path}`);
    if (typeof item.sha256 !== 'string' || item.sha256 !== sha256(buffer)) throw new Error(`hash mismatch in skill file ${item.path}`);
    for (const key of Object.keys(item)) if (!['path', 'size', 'sha256', 'content_b64'].includes(key)) throw new Error(`unexpected skill file field: ${key}`);
    seen.add(item.path);
    files.push({ path: item.path, size: item.size, sha256: item.sha256, content_b64: item.content_b64 });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  if (raw.format === 'flat') {
    if (files.length !== 1 || files[0].path !== `${raw.name}.md`) throw new Error('flat skill snapshot must contain exactly <name>.md');
  } else if (!files.some(file => file.path === 'SKILL.md')) {
    throw new Error('directory skill snapshot must contain SKILL.md');
  }
  for (const key of Object.keys(raw)) if (!['v', 'name', 'format', 'files'].includes(key)) throw new Error(`unexpected skill snapshot field: ${key}`);
  return { v: 1, name: raw.name, format: raw.format, files };
}

function canonicalSkillSnapshot(name, format, files) {
  const snapshot = { v: 1, name, format, files: [...files].sort((a, b) => a.path.localeCompare(b.path)) };
  const text = JSON.stringify(snapshot);
  parseSkillSnapshotText(text);
  return text;
}

export function mergeSkillConflict({ baseText, remoteText, candidateText }) {
  if (!baseText || !remoteText || !candidateText) return null;
  let base, remote, candidate;
  try {
    base = parseSkillSnapshotText(baseText);
    remote = parseSkillSnapshotText(remoteText);
    candidate = parseSkillSnapshotText(candidateText);
  } catch { return null; }
  const name = candidate.name;
  if (base.name !== name || remote.name !== name) return null;

  let format;
  if (remote.format === candidate.format) format = remote.format;
  else if (remote.format === base.format) format = candidate.format;
  else if (candidate.format === base.format) format = remote.format;
  else return null;

  const map = snapshot => new Map(snapshot.files.map(file => [file.path, file.content_b64]));
  const [bm, rm, cm] = [map(base), map(remote), map(candidate)];
  const paths = [...new Set([...bm.keys(), ...rm.keys(), ...cm.keys()])].sort((a, b) => a.localeCompare(b));
  const merged = [];
  for (const filePath of paths) {
    const b = bm.get(filePath), r = rm.get(filePath), c = cm.get(filePath);
    let chosen;
    if (r === c) chosen = r;
    else if (r === b) chosen = c;
    else if (c === b) chosen = r;
    else return null; // both edited/deleted the same file differently
    if (chosen === undefined) continue;
    let record;
    if (r === chosen) record = remote.files.find(file => file.path === filePath);
    else if (c === chosen) record = candidate.files.find(file => file.path === filePath);
    else record = base.files.find(file => file.path === filePath);
    if (!record) return null;
    merged.push({ ...record });
  }
  try {
    const text = canonicalSkillSnapshot(name, format, merged);
    parseSkillSnapshotText(text);
    return text;
  } catch { return null; }
}

function removeLocalSkillAt(found) {
  if (!found) return;
  if (found.format === 'dir') fs.rmSync(found.path, { recursive: true, force: true });
  else fs.rmSync(found.path, { force: true });
}

export function deleteLocalSkill(name, roots) {
  if (!isValidSkillName(name)) throw new Error('invalid skill name');
  let found;
  while ((found = findLocalSkill(name, roots))) removeLocalSkillAt(found);
}

export function applySkillSnapshot(name, text, roots) {
  if (!isValidSkillName(name) || !Array.isArray(roots) || roots.length === 0) throw new Error('invalid skill apply request');
  if (text === null || text === undefined) { deleteLocalSkill(name, roots); return; }
  const snapshot = parseSkillSnapshotText(text);
  if (snapshot.name !== name) throw new Error('skill snapshot name does not match the target');
  const existing = findLocalSkill(name, roots);
  const root = safeAbsoluteRoot(existing?.root ?? roots[0]);
  fs.mkdirSync(root, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  if (snapshot.format === 'dir') {
    const tempDir = path.join(root, `.synchub-skill-${name}-${suffix}.tmp`);
    try {
      fs.mkdirSync(tempDir, { recursive: true });
      for (const file of snapshot.files) {
        const target = path.resolve(tempDir, ...file.path.split('/'));
        if (!target.startsWith(path.resolve(tempDir) + path.sep)) throw new Error('unsafe skill file path');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(file.content_b64, 'base64'));
      }
      const targetDir = path.join(root, name);
      removeLocalSkillAt(findLocalSkill(name, [root]));
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tempDir, targetDir);
    } catch (error) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
    return;
  }
  const file = snapshot.files[0];
  const tempFile = path.join(root, `.synchub-skill-${name}-${suffix}.tmp`);
  try {
    fs.writeFileSync(tempFile, Buffer.from(file.content_b64, 'base64'));
    const targetFile = path.join(root, `${name}.md`);
    removeLocalSkillAt(findLocalSkill(name, [root]));
    fs.renameSync(tempFile, targetFile);
  } catch (error) {
    try { fs.rmSync(tempFile, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function normalizeSkillNames(raw) {
  const input = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\n]/);
  return [...new Set(input.map(value => typeof value === 'string' ? value.trim() : '').filter(isValidSkillName))];
}

export class SkillSyncEngine extends ItemSyncEngine {
  constructor({ client, allow, state, persist = () => {}, logger = console, syncLog = null, mutationIdFactory, roots, dshHome, agentsHome }) {
    const skillRoots = Array.isArray(roots) && roots.length ? roots.map(root => path.resolve(root)) : defaultSkillRoots({ dshHome, agentsHome });
    super({
      client, items: normalizeSkillNames(allow), state, stateField: 'skills', keyPrefix: SKILL_SYNC_KEY_PREFIX,
      category: 'skills', label: '技能', persist, logger, syncLog, mutationIdFactory,
      readLocal: async name => {
        try { return readLocalSkillSnapshot(name, skillRoots); }
        catch (error) {
          const wrapped = new Error(error?.message ?? String(error));
          wrapped.code = 'item_skip';
          throw wrapped;
        }
      },
      applyLocal: async (name, text) => applySkillSnapshot(name, text, skillRoots),
      validateRemote: text => { parseSkillSnapshotText(text); },
      mergeConflict: ({ baseText, remoteText, candidateText }) => mergeSkillConflict({ baseText, remoteText, candidateText }),
    });
    this.roots = skillRoots;
  }
}
