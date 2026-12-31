import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { compareSemver, mergePluginManifests } from '../plugin_merge.mjs';
import {
  PLUGIN_SYNC_KEY, PluginSyncEngine, hashManifest,
} from '../plugins.mjs';

const b = (name, version, enabled = true, source = `${name}@${version}`) => ({ name, source, version, enabled });
const manifest = bundles => JSON.stringify({
  v: 1,
  bundles: [...bundles].sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, source, version, enabled }) => ({ name, source, version, enabled })),
});
const b64 = text => Buffer.from(text, 'utf8').toString('base64');
const sha256 = text => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const silent = { info() {}, warn() {}, debug() {}, error() {} };

// The real 2026-12-25 conflict #3: r4 base, r5 remote from another device,
// and the local candidate after new plugins had been installed.
const baseBundles = [
  b('dsh-chrome-use', '0.30.1'),
  b('dsh-hot-reloader', '0.1.1'),
  b('dsh-opencode-go', '0.7.5'),
  b('dsh-session-cleaner', '0.8.6', true, 'github:jackxiao17/dsh-session-cleaner#591ed40b01844ffa6331fb6f79b20b96f7a98416'),
  b('dshmarket', '1.88.8'),
];
const remoteBundles = [
  b('dsh-chrome-use', '0.30.1'),
  b('dsh-hot-reloader', '0.1.1'),
  b('dsh-opencode-go', '0.7.6'),
  b('dsh-session-cleaner', '0.8.7', true, 'github:jackxiao17/dsh-session-cleaner#377122d00f955ae22f852007c36bd535db5375e1'),
  b('dshmarket', '1.88.8'),
];
const candidateBundles = [
  b('dsh-chrome-use', '0.31.0'),
  b('dsh-hot-reloader', '0.1.1'),
  b('dsh-opencode-go', '0.7.7'),
  b('dsh-session-cleaner', '0.8.7', true, 'github:jackxiao17/dsh-session-cleaner#377122d00f955ae22f852007c36bd535db5375e1'),
  b('dshmarket', '1.88.11'),
];
const baseText = manifest(baseBundles);
const remoteText = manifest(remoteBundles);
const candidateText = manifest(candidateBundles);
const candidateHash = 'sha256:9d225bb89f0a6b77cf7a518e5ecaa21e2d7abd814ad1eddff29cc676f4a7f97d';

test('mergePluginManifests resolves the real version-upgrade conflict to the newer local superset', () => {
  assert.equal(sha256(candidateText), candidateHash);
  const merged = mergePluginManifests({ baseText, remoteText, candidateText });
  assert.equal(merged.ok, true);
  assert.equal(merged.text, candidateText);
  assert.equal(sha256(merged.text), candidateHash);
  assert.ok(merged.decisions.some(d => d.name === 'dsh-opencode-go' && d.decision === 'local 0.7.7 > remote 0.7.6'));
  assert.ok(merged.decisions.some(d => d.name === 'dsh-chrome-use' && d.decision.startsWith('local')));
});

test('independent upgrades of different plugins auto-merge cleanly', () => {
  const base = manifest([b('alpha', '1.0.0'), b('beta', '1.0.0'), b('stable', '1.0.0')]);
  const remote = manifest([b('alpha', '1.0.0'), b('beta', '1.0.1'), b('stable', '1.0.0')]);
  const local = manifest([b('alpha', '1.0.1'), b('beta', '1.0.0'), b('stable', '1.0.0')]);
  const merged = mergePluginManifests({ baseText: base, remoteText: remote, candidateText: local });
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.bundles.map(x => [x.name, x.version]),
    [['alpha', '1.0.1'], ['beta', '1.0.1'], ['stable', '1.0.0']]);
});

test('same-plugin version bumps use semver ordering and compatible registry/Git sources', () => {
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('2.0.0-beta.1', '2.0.0'), -1);
  const base = manifest([b('alpha', '1.0.0')]);
  const remote = manifest([b('alpha', '1.2.0')]);
  const local = manifest([b('alpha', '1.10.0')]);
  assert.equal(mergePluginManifests({ baseText: base, remoteText: remote, candidateText: local }).bundles[0].version, '1.10.0');

  const gitBase = manifest([b('tool', '0.8.6', true, 'github:owner/tool#old')]);
  const gitRemote = manifest([b('tool', '0.8.7', true, 'github:owner/tool#remote')]);
  const gitLocal = manifest([b('tool', '0.9.0', true, 'github:owner/tool#local')]);
  const gitMerged = mergePluginManifests({ baseText: gitBase, remoteText: gitRemote, candidateText: gitLocal });
  assert.equal(gitMerged.ok, true);
  assert.equal(gitMerged.bundles[0].source, 'github:owner/tool#local');
});

test('enabled toggles, source switches and removal-vs-edit stay manual conflicts', () => {
  const base = manifest([b('alpha', '1.0.0')]);
  const disabled = manifest([b('alpha', '1.0.0', false)]);
  const upgraded = manifest([b('alpha', '1.0.1')]);
  let result = mergePluginManifests({ baseText: base, remoteText: upgraded, candidateText: disabled });
  assert.equal(result.ok, false);
  assert.match(result.reason, /alpha/);

  const switched = manifest([b('alpha', '1.0.1', true, 'github:someone/alpha#abc')]);
  result = mergePluginManifests({ baseText: base, remoteText: upgraded, candidateText: switched });
  assert.equal(result.ok, false);

  const withTwo = manifest([b('alpha', '1.0.0'), b('beta', '1.0.0')]);
  const removed = manifest([b('beta', '1.0.0')]);
  const betaBump = manifest([b('alpha', '1.0.0'), b('beta', '1.1.0')]);
  result = mergePluginManifests({ baseText: withTwo, remoteText: removed, candidateText: betaBump });
  assert.equal(result.ok, true);
  assert.deepEqual(result.bundles.map(x => [x.name, x.version]), [['beta', '1.1.0']]);
  result = mergePluginManifests({ baseText: withTwo, remoteText: removed, candidateText: upgraded });
  assert.equal(result.ok, false);

  assert.equal(mergePluginManifests({ baseText: '', remoteText: remoteText, candidateText }).ok, false);
});

function conflictDetail(id, remoteRevision, base, remote, candidate) {
  return {
    id, status: 'open', remote_revision: remoteRevision,
    base: { deleted: false, content_b64: b64(base) },
    remote: { deleted: false, content_b64: b64(remote) },
    candidate: { deleted: false, content_b64: b64(candidate) },
  };
}

test('PluginSyncEngine auto-resolves an open conflict and publishes it as the next revision', async () => {
  const localBundles = candidateBundles.map(x => ({
    ...x, installed: true, availability: 'profile',
  }));
  const pushes = [];
  const logs = [];
  const client = {
    async getItem() { return { revision: 5, contentText: remoteText, contentHash: hashManifest(remoteText) }; },
    async getConflict() { return conflictDetail(3, 5, baseText, remoteText, candidateText); },
    async push(args) { pushes.push(args); return { conflict: false, status: 'accepted', revision: 6, seq: 763, contentHash: candidateHash }; },
  };
  const manager = { async listBundles() { return localBundles.map(x => ({ ...x })); } };
  const state = { plugins: { baselineHash: hashManifest(baseText), baselineRevision: 4, conflictId: 3, pending: null, retryAt: 0 } };
  let persisted = 0;
  const engine = new PluginSyncEngine({
    pluginManager: manager, client, allow: candidateBundles.map(x => x.name), state,
    persist: () => { persisted += 1; }, logger: { info: m => logs.push(m), warn: m => logs.push(m) },
    mutationIdFactory: () => 'mutation-1', eventDriven: true,
  });
  await engine.tick();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].key, PLUGIN_SYNC_KEY);
  assert.equal(pushes[0].baseRevision, 5);
  assert.equal(pushes[0].resolvesConflictId, 3);
  assert.equal(pushes[0].payloadText, candidateText);
  assert.equal(state.plugins.conflictId, 0);
  assert.equal(state.plugins.baselineRevision, 6);
  assert.equal(state.plugins.baselineHash, candidateHash);
  assert.ok(persisted > 0);
  assert.ok(logs.some(line => line.includes('auto-merged plugin conflict #3 as revision 6')));
});

test('PluginSyncEngine auto-merges independent changes and applies remote-only plugin updates locally', async () => {
  const start = [b('alpha', '1.0.0'), b('beta', '1.0.0')];
  const remote = manifest([b('alpha', '1.0.1'), b('beta', '1.0.0')]);
  const local = manifest([b('alpha', '1.0.0'), b('beta', '1.0.1')]);
  const mergedText = manifest([b('alpha', '1.0.1'), b('beta', '1.0.1')]);
  const mergedHash = hashManifest(mergedText);
  // The local profile already has beta 1.0.1 (the candidate); alpha 1.0.0 is
  // still behind the remote and must be updated by applyRemoteAndCommit.
  const installed = [b('alpha', '1.0.0'), b('beta', '1.0.1')]
    .map(x => ({ ...x, installed: true, availability: 'profile', update: 'registry' }));
  const updates = [];
  const pushes = [];
  const manager = {
    async listBundles({ names } = {}) {
      return installed.filter(x => !names || names.includes(x.name)).map(x => ({ ...x }));
    },
    async updateBundle(name, version) {
      updates.push([name, version]);
      const item = installed.find(x => x.name === name);
      item.version = version; item.source = `${name}@${version}`;
      return { result: { application: 'applied' } };
    },
  };
  const client = {
    async getItem() { return { revision: 5, contentText: remote, contentHash: hashManifest(remote) }; },
    async getConflict() { return conflictDetail(7, 5, manifest(start), remote, local); },
    async push(args) { pushes.push(args); return { conflict: false, status: 'accepted', revision: 6, seq: 764, contentHash: mergedHash }; },
  };
  const state = { plugins: { baselineHash: hashManifest(manifest(start)), baselineRevision: 4, conflictId: 7, pending: null, retryAt: 0 } };
  const logs = [];
  const engine = new PluginSyncEngine({
    pluginManager: manager, client, allow: ['alpha', 'beta'], state,
    persist() {}, logger: { info: m => logs.push(m), warn: m => logs.push(m) },
    mutationIdFactory: () => 'mutation-2', eventDriven: true,
  });
  await engine.tick();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].payloadText, mergedText);
  assert.equal(pushes[0].resolvesConflictId, 7);
  assert.deepEqual(updates, [['alpha', '1.0.1']]);
  assert.equal(state.plugins.conflictId, 0);
  assert.equal(state.plugins.baselineRevision, 6);
  assert.equal(state.plugins.baselineHash, mergedHash);
  assert.ok(logs.some(line => line.includes('applying merged inventory locally')));
});

test('PluginSyncEngine leaves genuinely ambiguous conflicts open without pushing', async () => {
  const base = manifest([b('alpha', '1.0.0')]);
  const remote = manifest([b('alpha', '1.0.1')]);
  const local = manifest([b('alpha', '1.0.0', false)]);
  let pushes = 0;
  const logs = [];
  const client = {
    async getItem() { return { revision: 5, contentText: remote, contentHash: hashManifest(remote) }; },
    async getConflict() { return conflictDetail(9, 5, base, remote, local); },
    async push() { pushes += 1; throw new Error('must not push'); },
  };
  const manager = { async listBundles() { return [{ ...b('alpha', '1.0.0', false), installed: true, availability: 'profile' }]; } };
  const state = { plugins: { baselineHash: hashManifest(base), baselineRevision: 4, conflictId: 9, pending: null, retryAt: 0 } };
  const engine = new PluginSyncEngine({
    pluginManager: manager, client, allow: ['alpha'], state, persist() {},
    logger: { info: m => logs.push(m), warn: m => logs.push(m) }, eventDriven: true,
  });
  await engine.tick();
  assert.equal(pushes, 0);
  assert.equal(state.plugins.conflictId, 9);
  assert.ok(logs.some(line => line.includes('needs manual resolution') && line.includes('alpha')));
});

test('PluginSyncEngine auto-discovers plugins installed after startup when autoInstall is enabled', async () => {
  const hub = {
    remoteText: manifest([b('alpha', '1.0.0')]), revision: 1,
    pushes: [],
    async getItem() {
      return { revision: this.revision, contentText: this.remoteText, contentHash: hashManifest(this.remoteText) };
    },
    async push(args) {
      this.pushes.push(args);
      this.remoteText = args.payloadText;
      this.revision += 1;
      return { conflict: false, status: 'accepted', revision: this.revision, seq: 10, contentHash: hashManifest(this.remoteText) };
    },
  };
  const installed = [b('alpha', '1.0.0')].map(x => ({ ...x, installed: true, availability: 'profile', update: 'registry' }));
  const manager = {
    async listBundles({ names } = {}) {
      return installed.filter(x => !names || names.includes(x.name)).map(x => ({ ...x }));
    },
  };
  const state = { plugins: { baselineHash: hashManifest(hub.remoteText), baselineRevision: 1, conflictId: 0, pending: null, retryAt: 0 } };
  const logs = [];
  const engine = new PluginSyncEngine({
    pluginManager: manager, client: hub, autoInstall: true, allow: ['alpha'], state,
    logger: { info: m => logs.push(m), warn: m => logs.push(m) }, persist() {},
    mutationIdFactory: () => 'mutation-new-plugin', eventDriven: true,
  });
  // The Host was already running when the user installed beta.
  installed.push({ ...b('beta', '2.3.4'), installed: true, availability: 'profile', update: 'registry' });
  engine.start();
  await engine.tick();
  assert.equal(hub.pushes.length, 1, 'a plugin installed after startup must cause a manifest push');
  assert.equal(hub.pushes[0].baseRevision, 1);
  assert.deepEqual(JSON.parse(hub.pushes[0].payloadText).bundles.map(x => x.name), ['alpha', 'beta']);
  assert.equal(state.plugins.baselineRevision, 2);
  assert.ok(engine.allow.includes('beta'));
  assert.ok(logs.some(line => line.includes('auto-discovered') && line.includes('beta')));
});
