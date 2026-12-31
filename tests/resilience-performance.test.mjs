import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGame } from './exploration-harness.mjs';
import { createArena, getRoomCapacity, TICK } from '../co-op/arena.mjs';

// Offline resilience and performance audit for the exploration map and the
// co-op state machine. Complements world-reachability (fixpoint progress) and
// co-op-adversarial (server framing) with structural, bounds, replay and churn
// checks that stay pure and deterministic.

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const exists = (rel) => existsSync(join(root, rel));

const ALL_MODES = ['relay', 'runner', 'jump', 'platform', 'gravity', 'tanks', 'brawl', 'comets'];
const WORLD_W = 960;
const WORLD_H = 540;

function checkFinite(value) {
  if (typeof value === 'number') assert.ok(Number.isFinite(value), 'state holds a non-finite number');
  if (value && typeof value === 'object') Object.values(value).forEach(checkFinite);
}

// --- 92-room map integrity -------------------------------------------------

test('world defines exactly 92 uniquely keyed rooms whose ids match their keys', () => {
  const { rooms } = loadGame();
  const keys = Object.keys(rooms);
  assert.equal(keys.length, 92, 'the map must contain exactly 92 rooms');
  assert.equal(new Set(keys).size, 92, 'room keys must be unique');
  for (const [key, room] of Object.entries(rooms)) {
    assert.equal(room.id, key, 'room.id must equal its own map key');
  }
});

test('every portal and exit resolves to a known room and never loops onto itself', () => {
  const { rooms } = loadGame();
  const known = new Set(Object.keys(rooms));
  for (const room of Object.values(rooms)) {
    for (const edge of [...(room.exits ?? []), ...(room.portals ?? [])]) {
      assert.equal(typeof edge.to, 'string', room.id + ' has an edge without a target');
      assert.ok(known.has(edge.to), room.id + ' references unknown room "' + edge.to + '"');
      assert.notEqual(edge.to, room.id, room.id + ' teleports onto itself');
    }
  }
});

test('spawn points, portal endpoints and authored geometry stay inside the world', () => {
  const { rooms } = loadGame();
  const inBox = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= WORLD_W && y >= 0 && y <= WORLD_H;
  for (const room of Object.values(rooms)) {
    assert.ok(inBox(room.spawn.x, room.spawn.y), room.id + ' spawn is out of bounds');
    for (const portal of room.portals ?? []) {
      assert.ok(inBox(portal.x, portal.y), room.id + ' portal origin is out of bounds');
      assert.ok(inBox(portal.tx, 482), room.id + ' portal destination is out of bounds');
    }
    for (const edge of room.exits ?? []) {
      assert.ok(inBox(edge.tx, edge.ty), room.id + ' exit destination is out of bounds');
    }
  }
});

test('map sources reference only local assets that exist and never load from a CDN', () => {
  for (const rel of ['assets/exploration/world.js', 'assets/exploration/game.js', 'assets/exploration/labels.js']) {
    assert.doesNotMatch(read(rel), /https?:\/\//, rel + ' must not load from an external origin');
  }
  for (const page of ['index.html', 'co-op/index.html', 'classic/index.html']) {
    const text = read(page);
    for (const match of text.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const raw = match[1];
      if (/^(?:https?:|data:|mailto:|#|\/\/)/.test(raw)) continue;
      if (raw.startsWith('/')) continue;
      assert.ok(exists(join(dirname(page), raw.split(/[?#]/)[0])), page + ' references missing asset "' + raw + '"');
    }
  }
  const modules = ['assets/exploration/world.js', 'assets/exploration/game.js', 'assets/exploration/labels.js'];
  for (const file of readdirSync(join(root, 'co-op'))) {
    if (file.endsWith('.mjs')) modules.push('co-op/' + file);
  }
  for (const rel of modules) {
    const text = read(rel);
    for (const match of text.matchAll(/from\s*['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      assert.ok(exists(join(dirname(rel), spec)), rel + ' imports a missing module "' + spec + '"');
    }
  }
});

// --- PWA manifest and service worker ----------------------------------------

test('PWA manifest and service worker precache are local, complete and one-to-one', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.start_url, './', 'manifest start_url must stay local');
  assert.equal(manifest.scope, './', 'manifest scope must stay local');
  const iconFiles = new Set();
  for (const icon of manifest.icons) {
    const rel = icon.src.replace(/^\.\//, '');
    assert.ok(exists(rel), 'manifest icon is missing on disk: ' + icon.src);
    iconFiles.add(rel);
  }
  const sw = read('sw.js');
  assert.doesNotMatch(sw, /https?:\/\//, 'service worker must not reference external origins');
  const match = sw.match(/assetPaths\s*=\s*(\[[^\]]*\])/s);
  assert.ok(match, 'service worker must declare an assetPaths array');
  const paths = [...match[1].matchAll(/"\.\/([^"]+)"/g)].map((entry) => entry[1]);
  assert.ok(paths.length >= 8, 'unexpectedly few precached assets');
  assert.equal(new Set(paths).size, paths.length, 'service worker precache must not repeat assets');
  for (const rel of paths) {
    assert.ok(exists(rel), 'service worker precaches a missing asset: ' + rel);
  }
  const precached = new Set(['index.html', 'manifest.webmanifest', ...paths]);
  const entryRefs = [];
  for (const match of read('index.html').matchAll(/src="([^"]+)"/g)) entryRefs.push(match[1]);
  for (const match of read('index.html').matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) entryRefs.push(match[1]);
  for (const raw of entryRefs) {
    if (/^(?:https?:|data:|mailto:|#|\/)/.test(raw)) continue;
    const ref = raw.replace(/^\.\//, '').split(/[?#]/)[0];
    assert.ok(precached.has(ref) || iconFiles.has(ref), 'entry asset is not precached: ' + ref);
  }
});

// --- Co-op state-sync boundary stability (offline) --------------------------

test('arenas drop stale, replayed and malformed inputs and keep the ack monotonic', () => {
  for (const mode of ALL_MODES) {
    const game = createArena(mode);
    assert.ok(game.join('p0'));
    assert.ok(game.join('p1'));
    game.input('p0', { seq: 5, axis: 1 });
    game.input('p0', { seq: 3, axis: -1 }); // out-of-order: dropped
    game.input('p0', { seq: 5, axis: -1 }); // replay: dropped
    game.input('p0', { seq: '6', axis: -1 }); // non-integer sequence: dropped
    game.input('p0', { seq: 6, axis: -1 });
    game.step(TICK);
    const p0 = game.snapshot().players.find((player) => player.id === 'p0');
    assert.equal(p0.ack, 6, mode + ' ack must track the highest accepted sequence');
  }
});

test('arenas treat oversized and deeply nested inputs as inert without corrupting state', () => {
  for (const mode of ALL_MODES) {
    const game = createArena(mode);
    assert.ok(game.join('p0'));
    game.input('p0', { seq: 1, axis: 1 });
    game.step(TICK);
    const beforeCount = game.snapshot().players.length;
    game.input('p0', null);
    game.input('p0', []);
    game.input('p0', 42);
    game.input('p0', 'not-an-object');
    game.input('p0', { seq: Infinity });
    game.input('p0', { seq: 2, axis: 'x'.repeat(1 << 20) });
    game.input('p0', { seq: 3, axis: 0, nested: Array.from({ length: 1000 }, (_, i) => ({ i })) });
    game.step(TICK);
    const after = game.snapshot();
    checkFinite(after);
    assert.equal(after.players.length, beforeCount, mode + ' must not change the player count on malformed inputs');
    const p0 = after.players.find((player) => player.id === 'p0');
    assert.ok(p0.ack <= 3, mode + ' malformed sequences must not advance the ack');
  }
});

test('rapid join/leave churn frees capacity and leaves no stale players', () => {
  for (const mode of ALL_MODES) {
    const game = createArena(mode);
    const capacity = getRoomCapacity(mode);
    for (let round = 0; round < 60; round += 1) {
      assert.ok(game.join('churn'), mode + ' must accept a rejoining player');
      game.leave('churn');
    }
    assert.equal(game.size, 0, mode + ' must not leak players after churn');
    for (let i = 0; i < capacity; i += 1) assert.ok(game.join('p' + i), mode + ' must accept a full party after churn');
    assert.equal(game.join('overflow'), false, mode + ' must reject players beyond capacity');
    assert.equal(game.size, capacity, mode + ' size must equal capacity');
    game.leave('p0');
    assert.equal(game.size, capacity - 1, mode + ' leave must shrink the party');
    for (let i = 0; i < capacity; i += 1) game.leave('p' + i);
    assert.equal(game.size, 0, mode + ' must drain back to empty');
  }
});
