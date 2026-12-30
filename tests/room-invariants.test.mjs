import assert from 'node:assert/strict';
import test from 'node:test';
import {loadGame} from './exploration-harness.mjs';
import {createArena, getRoomCapacity, TICK} from '../co-op/arena.mjs';

// Model the progression graph independently of the existing physics replays.
// Only puzzles reachable in the prior round may open a new portal.
function closure(rooms) {
  const seen = new Set(['H0']);
  for (;;) {
    const before = [...seen];
    const solved = new Set(before.filter(id => rooms[id].puzzle));
    for (const id of before) {
      const room = rooms[id];
      for (const exit of [...room.exits, ...(room.portals || [])]) {
        assert.ok(Object.hasOwn(rooms, exit.to));
        if ((exit.needs || []).every(key => solved.has(key))) seen.add(exit.to);
      }
      if (room.astrolabe && before.filter(key => rooms[key].cores?.length).length >= 4 &&
          ['A2-5','A4-5','A6-5','A8-5'].every(key => solved.has(key))) seen.add('H2');
    }
    if (before.length === seen.size) return seen;
  }
}

test('all 92 rooms unlock without assuming future puzzle solutions', () => {
  const {rooms} = loadGame();
  assert.equal(closure(rooms).size, 92);
  const broken = structuredClone(rooms);
  for (const room of Object.values(broken)) {
    for (const portal of room.portals || []) {
      if (portal.to === 'B1-1') portal.needs = ['B1-1'];
    }
  }
  assert.ok(!closure(broken).has('B1-1'));
});

function checkFinite(value) {
  if (typeof value === 'number') assert.ok(Number.isFinite(value));
  if (value && typeof value === 'object') Object.values(value).forEach(checkFinite);
}

for (const mode of ['relay','runner','jump','platform','gravity','tanks','brawl','comets']) {
  test(mode + ' preserves latest input and finite state under mixed input and rejoin', () => {
    const game = createArena(mode);
    const cap = getRoomCapacity(mode);
    for (let i=0; i<cap; i++) assert.ok(game.join('p'+i));
    assert.equal(game.join('extra'), false);
    let seed = 277;
    const rand = () => (seed = (Math.imul(seed,1664525)+1013904223) >>> 0);
    for (let seq=1; seq<=300; seq++) {
      if (seq%40 === 0) {
        game.leave('p1');
        assert.ok(game.join('p1'));
      }
      game.input('p0', {seq, axis:rand()%3-1, jump:rand()%11===0, link:rand()%4===0, act:rand()%9===0});
      for (const bad of [null, [], 1, {seq:seq-1}, {seq:'2'}, {seq:-42}, {seq:Infinity}, {seq:0.5}]) {
        game.input('p0', bad);
      }
      game.step(TICK);
      const state = game.snapshot();
      checkFinite(state);
      assert.equal(state.players.find(player => player.id==='p0').ack, seq);
      assert.equal(game.size, cap);
    }
    for (let i=0; i<cap; i++) game.leave('p'+i);
    assert.equal(game.size,0);
  });
}
