import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  SkillSyncEngine, applySkillSnapshot, mergeSkillConflict, parseSkillSnapshotText,
  readLocalSkillSnapshot, SKILL_SYNC_KEY_PREFIX,
} from '../skills.mjs';
import {
  McpSyncEngine, applyMcpSnapshot, mcpSnapshotText, parseMcpSnapshotText,
  readLocalMcpSnapshot, readMcpServers, sanitizeMcpDefinition, MCP_SYNC_KEY_PREFIX,
} from '../mcp.mjs';
import { hashItemText } from '../item_sync.mjs';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'synchub-skills-mcp-'));
const sha = text => createHash('sha256').update(text).digest('hex');
const b64 = text => Buffer.from(text, 'utf8').toString('base64');
const fileRecord = (filePath, text) => ({
  path: filePath, size: Buffer.byteLength(text), sha256: sha(text), content_b64: b64(text),
});
const silent = { info() {}, warn() {}, debug() {}, error() {} };

function skillDir(root, name, files) {
  const dir = path.join(root, name);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

test('skill snapshots cover nested resources, skip hidden files and round-trip through another root', () => {
  const first = tmpRoot(), second = tmpRoot();
  try {
    const rootsA = [first], rootsB = [second];
    skillDir(first, 'my-skill', { 'SKILL.md': '# skill\n', 'references/guide.md': 'guide\n', '.secret': 'do not sync' });
    fs.writeFileSync(path.join(first, 'flat-skill.md'), '# flat\n');
    const dirSnap = readLocalSkillSnapshot('my-skill', rootsA);
    assert.ok(dirSnap);
    assert.equal(dirSnap.snapshot.format, 'dir');
    assert.deepEqual(dirSnap.snapshot.files.map(file => file.path).sort(), ['SKILL.md', 'references/guide.md'].sort());
    assert.equal(parseSkillSnapshotText(dirSnap.text).name, 'my-skill');
    applySkillSnapshot('my-skill', dirSnap.text, rootsB);
    assert.equal(fs.readFileSync(path.join(second, 'my-skill', 'references', 'guide.md'), 'utf8'), 'guide\n');
    assert.equal(fs.existsSync(path.join(second, 'my-skill', '.secret')), false);
    const flat = readLocalSkillSnapshot('flat-skill', rootsA);
    assert.equal(flat.snapshot.format, 'flat');
    applySkillSnapshot('flat-skill', flat.text, rootsB);
    assert.equal(fs.readFileSync(path.join(second, 'flat-skill.md'), 'utf8'), '# flat\n');
    applySkillSnapshot('flat-skill', null, rootsB);
    assert.equal(fs.existsSync(path.join(second, 'flat-skill.md')), false);
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('skill snapshot rejects traversal, symlinks, oversized bundles and invalid hashes', () => {
  const root = tmpRoot();
  try {
    const base = { v: 1, name: 'demo', format: 'dir', files: [fileRecord('SKILL.md', '# ok')] };
    assert.equal(parseSkillSnapshotText(JSON.stringify(base)).name, 'demo');
    const bad = (mutate) => {
      const value = structuredClone(base);
      mutate(value);
      assert.throws(() => parseSkillSnapshotText(JSON.stringify(value)));
    };
    bad(value => { value.files[0].path = '../escape.md'; });
    bad(value => { value.files[0].path = 'nested/.env'; });
    bad(value => { value.files[0].sha256 = '00'; });
    bad(value => { value.files[0].size = 999; });
    bad(value => { value.files[0].content_b64 = 'not base64!!'; });
    bad(value => { value.extra = true; });
    const huge = { v: 1, name: 'huge', format: 'flat', files: [fileRecord('huge.md', 'x'.repeat(512 * 1024 + 1))] };
    assert.throws(() => parseSkillSnapshotText(JSON.stringify(huge)), /too large/);
    skillDir(root, 'with-link', { 'SKILL.md': '# link' });
    try { fs.symlinkSync(path.join('..', '..', 'outside'), path.join(root, 'with-link', 'link')); } catch { /* Windows symlink privilege */ }
    if (fs.existsSync(path.join(root, 'with-link', 'link'))) {
      assert.throws(() => readLocalSkillSnapshot('with-link', [root]), /symlink/);
    }
    skillDir(root, 'big', { 'SKILL.md': 'x'.repeat(512 * 1024 + 1) });
    assert.throws(() => readLocalSkillSnapshot('big', [root]), /too large/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('three-way skill merge combines edits to different files but refuses same-file conflicts', () => {
  const snap = files => JSON.stringify({
    v: 1, name: 'demo', format: 'dir',
    files: Object.entries(files).map(([filePath, text]) => fileRecord(filePath, text)).sort((a, b) => a.path.localeCompare(b.path)),
  });
  const base = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'a0\n' });
  const remote = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'a-remote\n', 'references/r.md': 'remote-only\n' });
  const candidate = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'a0\n', 'notes/local.md': 'local-only\n' });
  const merged = mergeSkillConflict({ baseText: base, remoteText: remote, candidateText: candidate });
  assert.ok(merged);
  const parsed = parseSkillSnapshotText(merged);
  assert.deepEqual(parsed.files.map(file => file.path).sort(), ['SKILL.md', 'notes/local.md', 'references/a.md', 'references/r.md'].sort());
  const differentSame = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'a-local\n' });
  const remoteA = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'a-remote\n' });
  assert.equal(mergeSkillConflict({ baseText: base, remoteText: remoteA, candidateText: differentSame }), null);
  const deletedRemote = snap({ 'SKILL.md': 'base\n' });
  const editedCandidate = snap({ 'SKILL.md': 'base\n', 'references/a.md': 'edited\n' });
  assert.equal(mergeSkillConflict({ baseText: base, remoteText: deletedRemote, candidateText: editedCandidate }), null);
});

class MemoryHub {
  constructor() { this.items = new Map(); this.history = new Map(); this.conflicts = new Map(); this.nextConflict = 1; this.nextRevision = 1; this.pushes = []; }
  snapshot(text, deleted = false) { return { deleted, content_b64: deleted ? undefined : b64(text) }; }
  seed(key, text) {
    const revision = this.nextRevision++;
    this.items.set(key, { revision, text, deleted: false });
    this.history.set(key, new Map([[revision, { text, deleted: false }]]));
    return revision;
  }
  setRemote(key, text) {
    const revision = this.nextRevision++;
    this.items.set(key, { revision, text, deleted: false });
    this.history.get(key).set(revision, { text, deleted: false });
    return revision;
  }
  async getItem(key) {
    const item = this.items.get(key);
    if (!item) return null;
    return { key, revision: item.revision, deleted: item.deleted, contentText: item.deleted ? undefined : item.text };
  }
  async getConflict(id) { return this.conflicts.get(id) ?? null; }
  async push(args) {
    this.pushes.push(args);
    const key = args.key;
    const current = this.items.get(key) ?? { revision: 0, deleted: true, text: null };
    if (!this.history.has(key)) this.history.set(key, new Map());
    if (args.baseRevision !== current.revision) {
      const id = this.nextConflict++;
      const base = this.history.get(key).get(args.baseRevision) ?? { text: '', deleted: true };
      const remote = current.deleted ? { text: '', deleted: true } : { text: current.text, deleted: false };
      this.conflicts.set(id, {
        id, status: 'open', remote_revision: current.revision,
        base: this.snapshot(base.text, base.deleted),
        remote: this.snapshot(remote.text, remote.deleted),
        candidate: this.snapshot(args.payloadText ?? '', args.deleted === true),
      });
      return { conflict: true, conflictId: id };
    }
    const revision = this.nextRevision++;
    const deleted = args.deleted === true;
    const text = deleted ? null : args.payloadText;
    this.items.set(key, { revision, text, deleted });
    this.history.get(key).set(revision, { text, deleted });
    if (args.resolvesConflictId) {
      const conflict = this.conflicts.get(args.resolvesConflictId);
      if (conflict) { conflict.status = 'resolved'; conflict.resolved_revision = revision; }
    }
    return { conflict: false, status: 'accepted', revision };
  }
}

test('SkillSyncEngine auto-merges non-overlapping file edits within one skill', async () => {
  const root = tmpRoot();
  try {
    skillDir(root, 'demo', { 'SKILL.md': '# demo\n', 'references/a.md': 'a0\n' });
    const base = readLocalSkillSnapshot('demo', [root]).text;
    const hub = new MemoryHub();
    const revision = hub.seed(`${SKILL_SYNC_KEY_PREFIX}demo`, base);
    const remote = JSON.parse(base);
    remote.files.push(fileRecord('references/remote.md', 'from remote\n'));
    remote.files.sort((a, b) => a.path.localeCompare(b.path));
    hub.setRemote(`${SKILL_SYNC_KEY_PREFIX}demo`, JSON.stringify(remote));
    // Local edit on a different file after the remote change was made.
    fs.writeFileSync(path.join(root, 'demo', 'local.md'), 'from local\n');
    const state = { skills: { items: { demo: { baselineHash: hashItemText(base), baselineRevision: revision, conflictId: 0 } } } };
    const logs = [];
    const engine = new SkillSyncEngine({
      client: hub, allow: ['demo'], state, persist() {}, logger: { info: m => logs.push(m), warn: m => logs.push(m) },
      roots: [root], mutationIdFactory: () => 'm-skill',
    });
    engine.start();
    await engine.tick();
    const item = hub.items.get(`${SKILL_SYNC_KEY_PREFIX}demo`);
    assert.equal(item.revision, 3);
    assert.match(item.text, /local\.md/);
    assert.match(item.text, /remote\.md/);
    assert.equal(state.skills.items.demo.conflictId, 0);
    assert.equal(state.skills.items.demo.baselineRevision, 3);
    assert.ok(logs.some(line => line.includes('auto-merged 技能 "demo"')));
    assert.ok(fs.existsSync(path.join(root, 'demo', 'local.md')));
    assert.ok(fs.existsSync(path.join(root, 'demo', 'references', 'remote.md')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MCP sanitizer keeps portable definitions and rejects literal secrets, cwd, oauth and absolute commands', () => {
  const portable = {
    transport: 'stdio', command: 'npx', args: ['-y', 'example-mcp'],
    env: { API_TOKEN: '${credential:MCP_TOKEN}' },
  };
  const ok = sanitizeMcpDefinition('alpha', portable);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.definition, {
    args: ['-y', 'example-mcp'], command: 'npx', env: { API_TOKEN: '${credential:MCP_TOKEN}' }, transport: 'stdio',
  });
  assert.equal('enabled' in ok.definition, false);
  assert.equal(parseMcpSnapshotText(mcpSnapshotText('alpha', ok.definition)).name, 'alpha');
  for (const entry of [
    { ...portable, env: { API_TOKEN: 'plain-secret' } },
    { ...portable, env: { API_TOKEN: 'Bearer xyz' } },
    { ...portable, cwd: 'C:/work/project' },
    { ...portable, oauth: { credentialKey: 'alpha' } },
    { ...portable, command: 'C:/tools/server.exe' },
    { ...portable, extra: true },
    { transport: 'sse', url: 'https://example.com' },
    { transport: 'streamable-http', url: 'https://user:pass@example.com/mcp' },
    { transport: 'streamable-http', url: 'https://example.com/mcp?access_token=literal' },
  ]) {
    const checked = sanitizeMcpDefinition('alpha', entry);
    assert.equal(checked.ok, false, JSON.stringify(entry));
  }
  const http = sanitizeMcpDefinition('remote', {
    transport: 'streamable-http', url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer ${credential:MCP_TOKEN}' },
  });
  assert.equal(http.ok, true);
  assert.equal(http.definition.headers.Authorization, 'Bearer ${credential:MCP_TOKEN}');
});

function makeEditor(initial = {}) {
  const info = {
    entry: { options: { id: 'include:mcp-manager', name: '@deepseek-ai/dsh-mcp-manager' } },
    inherited: { servers: structuredClone(initial) }, override: {},
  };
  return {
    info,
    configuration: () => [info],
    async edit(entry, change) { info.override = change(info.override, info.inherited); },
  };
}

test('MCP apply creates new remote servers disabled, preserves enabled and round-trips safe definitions', async () => {
  const editor = makeEditor();
  const text = mcpSnapshotText('remote', { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' });
  await applyMcpSnapshot(editor, 'remote', text);
  assert.equal(readMcpServers(editor).remote.enabled, false);
  assert.equal(readMcpServers(editor).remote.url, 'https://mcp.example.com/mcp');
  // User enables it locally; an incoming definition update must keep that choice.
  editor.info.override.servers.remote.enabled = true;
  const updated = mcpSnapshotText('remote', { transport: 'streamable-http', url: 'https://mcp2.example.com/mcp' });
  await applyMcpSnapshot(editor, 'remote', updated);
  assert.equal(readMcpServers(editor).remote.enabled, true);
  assert.equal(readMcpServers(editor).remote.url, 'https://mcp2.example.com/mcp');
  const local = readLocalMcpSnapshot(editor, 'remote');
  assert.equal(parseMcpSnapshotText(local.text).name, 'remote');
  assert.equal(local.text.includes('"enabled"'), false);
  await applyMcpSnapshot(editor, 'remote', null);
  assert.equal('remote' in readMcpServers(editor), false);
});

test('McpSyncEngine publishes allowlisted portable definitions and skips literal-secret servers', async () => {
  const editor = makeEditor({
    safe: { transport: 'stdio', command: 'npx', args: ['safe-mcp'], env: { TOKEN: '${credential:SAFE_TOKEN}' }, enabled: true },
    secret: { transport: 'stdio', command: 'npx', args: ['secret-mcp'], env: { TOKEN: 'literal-secret' }, enabled: true },
    other: { transport: 'stdio', command: 'npx', args: ['not-allowed'], enabled: true },
  });
  const hub = new MemoryHub();
  const state = {};
  const logs = [], records = [];
  const engine = new McpSyncEngine({
    client: hub, editor, allow: ['safe', 'secret'], state, persist() {}, mutationIdFactory: () => 'm-mcp',
    logger: { info: m => logs.push(m), warn: m => logs.push(m) },
    syncLog: { record: r => records.push(r) },
  });
  engine.start();
  await engine.tick();
  assert.ok(hub.items.has(`${MCP_SYNC_KEY_PREFIX}safe`));
  assert.equal(hub.items.get(`${MCP_SYNC_KEY_PREFIX}safe`).text.includes('${credential:SAFE_TOKEN}'), true);
  assert.equal(hub.items.has(`${MCP_SYNC_KEY_PREFIX}secret`), false);
  assert.ok(logs.some(line => line.includes('skipped') && line.includes('secret')));
  assert.equal(records.some(r => r.status === 'error'), false);
  assert.equal(state.mcp.items.safe.baselineRevision, 1);
  // Remote-only MCP is created locally disabled.
  const remote = mcpSnapshotText('incoming', { transport: 'streamable-http', url: 'https://incoming.example.com/mcp' });
  hub.seed(`${MCP_SYNC_KEY_PREFIX}incoming`, remote);
  const incoming = new McpSyncEngine({
    client: hub, editor, allow: ['incoming'], state, persist() {}, logger: silent, syncLog: { record() {} },
  });
  incoming.start();
  await incoming.tick();
  assert.equal(readMcpServers(editor).incoming.enabled, false);
  assert.equal(state.mcp.items.incoming.baselineRevision, 2);
});
