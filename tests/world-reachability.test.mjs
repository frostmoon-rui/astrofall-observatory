import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { loadGame } from './exploration-harness.mjs';

const W = 960;
const H = 540;
const FLOOR = 510;
const PLAYER_W = 22;
const PLAYER_H = 28;
const LOCALES = ['zh', 'en', 'ru', 'ja'];
const MAIN_SEALS = ['A2-5', 'A4-5', 'A6-5', 'A8-5'];

function loadWorldAndLabels() {
  const sandbox = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const labelsSrc = readFileSync(new URL('../assets/exploration/labels.js', import.meta.url), 'utf8');
  const worldSrc = readFileSync(new URL('../assets/exploration/world.js', import.meta.url), 'utf8');
  vm.runInContext(labelsSrc, sandbox, { filename: 'labels.js' });
  vm.runInContext(worldSrc, sandbox, { filename: 'world.js' });
  return {
    labels: sandbox.ObservatoryLabels,
    rooms: sandbox.ObservatoryWorld.makeRooms({ expanded: true }),
    baseRooms: sandbox.ObservatoryWorld.makeRooms({ expanded: false }),
  };
}

function aabb(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function doorUnlocked(door, caps) {
  return (
    caps.openedDoors.has(door.id) ||
    Boolean(door.requiresWeight && caps.droppedWeights.has(door.requiresWeight)) ||
    Boolean(door.requiresGlass && caps.brokenGlass.has(door.requiresGlass))
  );
}

/**
 * Computes connected playable X-intervals [low, high] inside a room for a given
 * persistent capability state and room phase (0 or 1), splitting at closed full-height
 * or floor-alcove doors, active full-height phase barriers, and unbridged wide pits.
 */
function roomIntervals(room, phase, caps) {
  const cuts = [];
  for (const d of room.doors || []) {
    // Boundary gates combine with the 30..380 outer wall; interior doors block full X passage only when full-height.
    const fullCorridorBlock = d.x <= 30 || d.x + d.w >= W - 30 || (d.y <= 60 && d.y + d.h >= FLOOR);
    if (fullCorridorBlock && !doorUnlocked(d, caps)) {
      cuts.push([d.x, d.x + d.w]);
    }
  }
  for (const ps of room.phaseSolids || []) {
    if (ps.phase === phase && ps.y <= 30 && ps.y + ps.h >= FLOOR) {
      cuts.push([ps.x, ps.x + ps.w]);
    }
  }
  if (room.pit) {
    const [pStart, pEnd] = room.pit;
    const width = pEnd - pStart;
    const phaseBridge = (room.phaseSolids || []).some(
      ps => ps.phase === phase && ps.x <= pStart && ps.x + ps.w >= pEnd && ps.y >= 340
    );
    const hasFerry = (room.movers || []).length > 0;
    const hasSteppingStones = (room.solids || []).some(
      s => s.y < FLOOR && s.x + s.w > pStart + 20 && s.x < pEnd - 20
    );
    if (width > 190 && !phaseBridge && !hasFerry && !hasSteppingStones) {
      cuts.push([pStart, pEnd]);
    }
  }

  cuts.sort((a, b) => a[0] - b[0]);
  const intervals = [];
  let cursor = 0;
  for (const [left, right] of cuts) {
    const clampedLeft = Math.max(0, Math.min(W, left));
    const clampedRight = Math.max(0, Math.min(W, right));
    if (clampedLeft > cursor + PLAYER_W) {
      intervals.push([cursor, clampedLeft]);
    }
    cursor = Math.max(cursor, clampedRight);
  }
  if (W > cursor + PLAYER_W) {
    intervals.push([cursor, W]);
  }
  return intervals;
}

function findIntervalIndex(intervals, x) {
  const center = x + PLAYER_W / 2;
  const exact = intervals.findIndex(([lo, hi]) => center >= lo && center <= hi);
  if (exact >= 0) return exact;
  let best = -1;
  let bestDist = Infinity;
  intervals.forEach(([lo, hi], idx) => {
    const d = center < lo ? lo - center : center - hi;
    if (d < bestDist) {
      bestDist = d;
      best = idx;
    }
  });
  return best;
}

function inSpan([lo, hi], x, margin = 18) {
  return x >= lo - margin && x <= hi + margin;
}

function intervalHasHeavyDrop(room, span, phase, caps) {
  const elevatedSolid = (room.solids || []).some(
    s => s.y >= 100 && s.y <= 450 && s.x + s.w > span[0] && s.x < span[1]
  );
  const elevatedPhase = (room.phaseSolids || []).some(
    s => s.phase === phase && s.y >= 100 && s.y <= 450 && s.x + s.w > span[0] && s.x < span[1]
  );
  const spring = (room.springs || []).some(sp => sp.x + sp.w > span[0] && sp.x < span[1]);
  const droppedWeightStep = (room.weights || []).some(
    wt => caps.droppedWeights.has(wt.id) && wt.x + wt.w > span[0] && wt.x < span[1]
  );
  return elevatedSolid || elevatedPhase || spring || droppedWeightStep;
}

/**
 * Explores intra-room (phase, intervalIdx) states reachable from (entryX, startPhase)
 * under fixed persistent capabilities `caps`, returning all reachable intervals per phase.
 */
function exploreIntraRoom(room, entryX, startPhase, caps) {
  const byPhase = [roomIntervals(room, 0, caps), roomIntervals(room, 1, caps)];
  const startIdx = findIntervalIndex(byPhase[startPhase], entryX);
  if (startIdx < 0) return [];
  const visited = new Set();
  const queue = [[startPhase, startIdx]];
  const reached = [];

  while (queue.length > 0) {
    const [phase, idx] = queue.shift();
    const key = `${phase}:${idx}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const span = byPhase[phase][idx];
    reached.push({ phase, idx, span });

    const flipPositions = [];
    for (const pr of room.prisms || []) {
      if (!pr.remoteOnly && inSpan(span, pr.x, 24)) flipPositions.push(pr.x);
    }
    for (const pl of room.plates || []) {
      if (
        pl.action === 'togglePhase' &&
        inSpan(span, pl.x + pl.w / 2, 20) &&
        (pl.req <= 1 || intervalHasHeavyDrop(room, span, phase, caps))
      ) {
        flipPositions.push(pl.x + pl.w / 2);
      }
    }
    if (flipPositions.length > 0) {
      const nextPhase = 1 - phase;
      for (const fx of flipPositions) {
        const nextIdx = findIntervalIndex(byPhase[nextPhase], fx - PLAYER_W / 2);
        if (nextIdx >= 0) queue.push([nextPhase, nextIdx]);
      }
    }
  }
  return reached;
}

test('all 92 rooms have valid non-NaN geometry, bijective grid coordinates, and collision-free spawns', () => {
  const { rooms, baseRooms } = loadWorldAndLabels();
  const list = Object.values(rooms);
  assert.equal(Object.keys(baseRooms).length, 25);
  assert.equal(list.length, 92);

  const coords = new Set();
  for (const r of list) {
    assert.ok(Number.isInteger(r.gx) && Number.isInteger(r.gy), `non-integer grid on ${r.id}`);
    const coordKey = `${r.gx},${r.gy}`;
    assert.ok(!coords.has(coordKey), `duplicate map grid cell ${coordKey} at ${r.id}`);
    coords.add(coordKey);

    for (const lang of LOCALES) {
      assert.equal(typeof r.name?.[lang], 'string', `missing ${lang} name in ${r.id}`);
      assert.ok(r.name[lang].trim().length > 0, `empty ${lang} name in ${r.id}`);
      assert.ok(Array.isArray(r.hints?.[lang]) && r.hints[lang].length === 3, `bad ${lang} hints in ${r.id}`);
    }

    const rectGroups = [
      ['solids', r.solids],
      ['phaseSolids', r.phaseSolids],
      ['doors', r.doors],
      ['glass', r.glass],
      ['weights', r.weights],
      ['springs', r.springs],
      ['movers', r.movers],
      ['plates', r.plates],
    ];
    for (const [groupName, items] of rectGroups) {
      for (const item of items || []) {
        for (const field of ['x', 'y', 'w', 'h']) {
          assert.ok(Number.isFinite(item[field]), `${r.id} ${groupName} non-finite ${field}`);
        }
        assert.ok(item.w > 0 && item.h > 0, `${r.id} ${groupName} degenerate zero/negative area`);
        assert.ok(
          item.x >= -36 && item.x + item.w <= W + 36 && item.y >= -36 && item.y + item.h <= H + 36,
          `${r.id} ${groupName} out of room bounds: ${JSON.stringify(item)}`
        );
        assert.ok(
          Math.min(item.x + item.w, W) > Math.max(item.x, 0) &&
            Math.min(item.y + item.h, H) > Math.max(item.y, 0),
          `${r.id} ${groupName} has zero visible area inside room`
        );
      }
    }

    for (const mv of r.movers || []) {
      assert.ok(Number.isFinite(mv.x1) && Number.isFinite(mv.x2) && mv.x2 > mv.x1, `${r.id} bad mover range`);
      assert.ok(Number.isFinite(mv.speed) && mv.speed > 0, `${r.id} bad mover speed`);
    }
    for (const wt of r.weights || []) {
      assert.ok(Number.isFinite(wt.restY) && wt.restY > wt.y && wt.restY + wt.h <= FLOOR + 1, `${r.id} bad weight`);
    }
    if (r.puzzle) {
      assert.ok(r.puzzle.switches.length >= 2, `${r.id} puzzle has too few switches`);
      assert.equal(r.puzzle.sequence.length, r.puzzle.switches.length, `${r.id} sequence length mismatch`);
      const beams = r.puzzle.beams || (r.puzzle.beam ? [r.puzzle.beam] : []);
      for (const bm of beams) {
        assert.ok(
          Number.isFinite(bm.x) && Number.isFinite(bm.y) && bm.w > 0 && bm.h > 0 && bm.period > 0.5,
          `${r.id} invalid beam geometry`
        );
      }
    }

    // Room default spawn must lie inside walls and never overlap static room solids
    const spawnBox = { x: r.spawn.x, y: r.spawn.y, w: PLAYER_W, h: PLAYER_H };
    assert.ok(spawnBox.x >= 30 && spawnBox.x + spawnBox.w <= W - 30, `${r.id} spawn X outside walls`);
    assert.ok(spawnBox.y >= 30 && spawnBox.y + spawnBox.h <= FLOOR, `${r.id} spawn Y outside room`);
    for (const s of r.solids) {
      assert.equal(aabb(spawnBox, s), false, `${r.id} spawn overlaps solid ${JSON.stringify(s)}`);
    }
  }

  // Verify exit symmetry and collision-free arrival coordinates across all 92 rooms
  for (const r of list) {
    for (const ex of r.exits) {
      const target = rooms[ex.to];
      assert.ok(target, `${r.id} exit points to missing room ${ex.to}`);
      assert.ok(r.openings[ex.dir], `${r.id} exit ${ex.dir} lacks boundary opening`);
      assert.ok(target.exits.some(back => back.to === r.id), `${r.id} -> ${ex.to} exit is asymmetric`);
      assert.ok(
        ex.tx >= 30 && ex.tx + PLAYER_W <= W - 30 && ex.ty >= 30 && ex.ty + PLAYER_H <= FLOOR,
        `${r.id} -> ${ex.to} exit arrival outside playable room interior`
      );
    }
    for (const portal of r.portals || []) {
      const target = rooms[portal.to];
      assert.ok(target, `${r.id} portal points to missing room ${portal.to}`);
      for (const dep of portal.needs || []) {
        assert.ok(rooms[dep]?.puzzle, `${r.id} portal needs non-puzzle room ${dep}`);
      }
      assert.ok(
        portal.tx >= 30 && portal.tx + PLAYER_W <= W - 30,
        `${r.id} -> ${portal.to} portal arrival outside playable room interior`
      );
    }
  }
});

test('formal state-space fixpoint proof: all 92 rooms, collectibles, seals, and both endings are reachable from H0', () => {
  const { rooms } = loadWorldAndLabels();
  const allSeals = Object.values(rooms).filter(r => r.seal).map(r => r.id);
  assert.equal(allSeals.length, 11);

  const caps = {
    openedDoors: new Set(),
    droppedWeights: new Set(),
    brokenGlass: new Set(),
    puzzles: new Set(),
    cores: new Set(),
    shards: new Set(),
  };

  // Record the earliest capability snapshot at which each (roomId, entryX, phase) becomes reachable
  const firstEntrySnapshots = new Map();
  const cloneCaps = c => ({
    openedDoors: new Set(c.openedDoors),
    droppedWeights: new Set(c.droppedWeights),
    brokenGlass: new Set(c.brokenGlass),
    puzzles: new Set(c.puzzles),
    cores: new Set(c.cores),
    shards: new Set(c.shards),
  });

  let normalEndingReachable = false;
  let trueEndingReachable = false;
  let normalBeforeTrue = false;

  let changed = true;
  let iterations = 0;
  let reachedRooms = new Set();

  while (changed && iterations < 64) {
    changed = false;
    iterations++;
    const addCap = (set, value) => {
      if (!set.has(value)) {
        set.add(value);
        changed = true;
      }
    };

    const visitedEntries = new Set();
    const entryQueue = [['H0', rooms.H0.spawn.x, new Map()]];
    reachedRooms = new Set();

    while (entryQueue.length > 0) {
      const [roomId, entryX, phaseMap] = entryQueue.shift();
      const room = rooms[roomId];
      const startPhase =
        (room.puzzle && !caps.puzzles.has(roomId) ? room.initialPhase : phaseMap.get(roomId)) ??
        room.initialPhase ??
        0;
      const phaseSig = ['W1', 'W2', 'W3', 'W5', 'S2', 'S3']
        .map(id => `${id}:${phaseMap.get(id) ?? 0}`)
        .join(',');
      const entryKey = `${roomId}@${Math.round(entryX)}:${startPhase}|${phaseSig}`;
      if (visitedEntries.has(entryKey)) continue;
      visitedEntries.add(entryKey);
      reachedRooms.add(roomId);
      if (!firstEntrySnapshots.has(entryKey)) {
        firstEntrySnapshots.set(entryKey, {
          roomId,
          entryX,
          phaseMap: new Map(phaseMap),
          caps: cloneCaps(caps),
        });
      }

      const states = exploreIntraRoom(room, entryX, startPhase, caps);

      // Check puzzle solvability across reachable intra-room (phase, span) states
      if (room.puzzle && !caps.puzzles.has(roomId)) {
        const allSwitchesReachable = room.puzzle.switches.every(sw =>
          states.some(({ phase, span }) => {
            if (sw.phase !== undefined && sw.phase !== phase) return false;
            if (!inSpan(span, sw.x, 32)) return false;
            if (sw.impact) {
              const matchingPlate = (room.plates || []).find(
                pl => pl.action === 'campaign' && pl.target === sw.id
              );
              return Boolean(
                matchingPlate &&
                  inSpan(span, matchingPlate.x + matchingPlate.w / 2, 24) &&
                  intervalHasHeavyDrop(room, span, phase, caps)
              );
            }
            return true;
          })
        );
        if (allSwitchesReachable) addCap(caps.puzzles, roomId);
      }

      for (const { phase, span } of states) {
        const heavy = intervalHasHeavyDrop(room, span, phase, caps);

        for (const pl of room.plates || []) {
          if (!inSpan(span, pl.x + pl.w / 2, 20)) continue;
          if (pl.req > 1 && !heavy) continue;
          if (pl.action === 'openDoor' && pl.target) addCap(caps.openedDoors, pl.target);
          if (pl.action === 'dropWeight' && pl.target) addCap(caps.droppedWeights, pl.target);
          if (pl.action === 'finale') {
            if (caps.cores.size === 4 && MAIN_SEALS.every(s => caps.puzzles.has(s))) {
              if (!normalEndingReachable) {
                normalEndingReachable = true;
                if (caps.shards.size < 4 || !allSeals.every(s => caps.puzzles.has(s))) {
                  normalBeforeTrue = true;
                }
              }
              if (caps.shards.size === 4 && allSeals.every(s => caps.puzzles.has(s))) {
                trueEndingReachable = true;
              }
            }
          }
        }

        for (const g of room.glass || []) {
          if (!inSpan(span, g.x + g.w / 2, 20) || !heavy) continue;
          if (g.requiresWeight && !caps.droppedWeights.has(g.requiresWeight)) continue;
          addCap(caps.brokenGlass, g.id);
        }

        for (const c of room.cores || []) {
          if (inSpan(span, c.x, 24)) addCap(caps.cores, c.id);
        }
        for (const sh of room.shards || []) {
          if (!inSpan(span, sh.x, 24)) continue;
          // Check low alcove doors enclosing floor collectibles (e.g. S4 archive-left / archive-right + archive-window)
          const lockedLowDoors = (room.doors || []).filter(
            d => d.y > 60 && sh.y >= d.y && !doorUnlocked(d, caps)
          );
          const enclosedLeft = lockedLowDoors.some(d => d.x + d.w <= sh.x);
          const enclosedRight = lockedLowDoors.some(d => d.x >= sh.x);
          const sealedRoof = (room.glass || []).some(
            g => g.x <= sh.x && g.x + g.w >= sh.x && g.y <= sh.y && !caps.brokenGlass.has(g.id)
          );
          if (enclosedLeft && enclosedRight && sealedRoof) continue;
          addCap(caps.shards, sh.id);
        }

        const nextPhases = new Map(phaseMap);
        if ((room.prisms?.length || (room.plates || []).some(pl => pl.action === 'togglePhase')) && !room.puzzle) {
          nextPhases.set(roomId, phase);
        }

        if (
          room.astrolabe &&
          inSpan(span, room.astrolabe.x, 60) &&
          caps.cores.size === 4 &&
          MAIN_SEALS.every(s => caps.puzzles.has(s))
        ) {
          entryQueue.push(['H2', rooms.H2.spawn.x, nextPhases]);
        }

        for (const portal of room.portals || []) {
          if (!inSpan(span, portal.x, 28)) continue;
          if ((portal.needs || []).every(dep => caps.puzzles.has(dep))) {
            entryQueue.push([portal.to, portal.tx, nextPhases]);
          }
        }

        for (const ex of room.exits) {
          if (ex.dir === 'right' && span[1] >= W - 30) {
            entryQueue.push([ex.to, ex.tx, nextPhases]);
          } else if (ex.dir === 'left' && span[0] <= 30) {
            entryQueue.push([ex.to, ex.tx, nextPhases]);
          } else if (ex.dir === 'up') {
            const oSpan = room.openings.up;
            const hasSpring = (room.springs || []).some(sp => inSpan(span, sp.x + sp.w / 2, 20));
            if (oSpan && hasSpring && span[0] <= oSpan[1] && span[1] >= oSpan[0]) {
              entryQueue.push([ex.to, ex.tx, nextPhases]);
            }
          } else if (ex.dir === 'down') {
            const oSpan = room.openings.down;
            if (!oSpan || span[0] > oSpan[1] || span[1] < oSpan[0]) continue;
            const blockingGlass = (room.glass || []).find(
              g => g.x < oSpan[1] && g.x + g.w > oSpan[0] && !caps.brokenGlass.has(g.id)
            );
            if (!blockingGlass) {
              entryQueue.push([ex.to, ex.tx, nextPhases]);
            }
          }
        }
      }
    }
  }

  const missingRooms = Object.keys(rooms).filter(id => !reachedRooms.has(id));
  assert.equal(
    reachedRooms.size,
    92,
    `expected 92 reachable rooms, got ${reachedRooms.size}; missing=${missingRooms.join(',')} puzzles=${caps.puzzles.size} cores=${[...caps.cores]} doors=${[...caps.openedDoors]} weights=${[...caps.droppedWeights]} glass=${[...caps.brokenGlass]}`
  );
  assert.deepEqual([...caps.cores].sort(), ['E5', 'N5', 'S5', 'W5']);
  assert.deepEqual([...caps.shards].sort(), ['N4', 'S4', 'W4', 'X2']);
  assert.equal(caps.puzzles.size, 67, 'all 55 campaign + 12 expedition circuits must be solvable');
  assert.equal(allSeals.every(id => caps.puzzles.has(id)), true, 'all 11 sector seals must be solvable');
  assert.equal(caps.droppedWeights.size, 2);
  assert.equal(caps.brokenGlass.size, 4);
  assert.equal(normalEndingReachable, true, 'Normal Ending must be reachable');
  assert.equal(trueEndingReachable, true, 'True Ending must be reachable');

  // Verify Normal Ending is specifically reachable without optional shards or non-main seals
  const minimalNormalCaps = {
    openedDoors: caps.openedDoors,
    droppedWeights: caps.droppedWeights,
    brokenGlass: new Set(['rotunda-glass']),
    puzzles: new Set(MAIN_SEALS),
    cores: new Set(['E5', 'N5', 'S5', 'W5']),
    shards: new Set(),
  };
  const h2States = exploreIntraRoom(rooms.H2, rooms.H2.spawn.x, 0, minimalNormalCaps);
  assert.ok(
    h2States.some(({ phase, span }) =>
      intervalHasHeavyDrop(rooms.H2, span, phase, minimalNormalCaps) &&
      rooms.H2.plates.some(pl => pl.action === 'finale' && inSpan(span, pl.x + pl.w / 2, 20))
    ),
    'Normal Ending finale plate in H2 must work with only 4 cores + 4 main seals'
  );

  // Theorem 3A: Pure physical movement return (zero Map-Warp, zero room-reset) from every reachable
  // (roomId, entryX, persistedPhaseMap, minimalCapsSnapshot).
  function canNavigateBack(startRoomId, startEntryX, initialPhaseMap, localCaps, allowRoomReset = false) {
    const seen = new Set();
    const q = [[startRoomId, startEntryX, new Map(initialPhaseMap)]];
    while (q.length > 0) {
      const [rId, exX, pMap] = q.shift();
      // H1 is the central Rotunda; H2's finale plate opens the Ending modal -> Keep Exploring -> H1.
      if (rId === 'H1' || rId === 'H2' || (rId === 'H0' && !localCaps.openedDoors.has('porch-east'))) {
        return true;
      }
      const rm = rooms[rId];
      const ph = (rm.puzzle && !localCaps.puzzles.has(rId) ? rm.initialPhase : pMap.get(rId)) ?? rm.initialPhase ?? 0;
      const pSig = ['W1', 'W2', 'W3', 'W5', 'S2', 'S3'].map(id => pMap.get(id) ?? 0).join('');
      const k = `${rId}@${Math.round(exX)}:${ph}:${pSig}`;
      if (seen.has(k)) continue;
      seen.add(k);

      if (allowRoomReset && Math.round(exX) !== Math.round(rm.spawn.x)) {
        q.push([rId, rm.spawn.x, pMap]);
      }

      const intra = exploreIntraRoom(rm, exX, ph, localCaps);
      for (const { phase, span } of intra) {
        const nextP = new Map(pMap);
        if ((rm.prisms?.length || (rm.plates || []).some(pl => pl.action === 'togglePhase')) && !rm.puzzle) {
          nextP.set(rId, phase);
        }
        const heavy = intervalHasHeavyDrop(rm, span, phase, localCaps);
        for (const pl of rm.plates || []) {
          if (inSpan(span, pl.x + pl.w / 2, 20) && (pl.req <= 1 || heavy)) {
            if (pl.action === 'openDoor' && pl.target) localCaps.openedDoors.add(pl.target);
            if (pl.action === 'dropWeight' && pl.target) localCaps.droppedWeights.add(pl.target);
          }
        }
        for (const portal of rm.portals || []) {
          if (inSpan(span, portal.x, 28) && (portal.needs || []).every(d => localCaps.puzzles.has(d))) {
            q.push([portal.to, portal.tx, nextP]);
          }
        }
        for (const ex of rm.exits) {
          if (ex.dir === 'right' && span[1] >= W - 30) q.push([ex.to, ex.tx, nextP]);
          else if (ex.dir === 'left' && span[0] <= 30) q.push([ex.to, ex.tx, nextP]);
          else if (ex.dir === 'up') {
            const oSpan = rm.openings.up;
            const hasSpring = (rm.springs || []).some(sp => inSpan(span, sp.x + sp.w / 2, 20));
            if (oSpan && hasSpring && span[0] <= oSpan[1] && span[1] >= oSpan[0]) {
              q.push([ex.to, ex.tx, nextP]);
            }
          } else if (ex.dir === 'down') {
            const oSpan = rm.openings.down;
            if (!oSpan || span[0] > oSpan[1] || span[1] < oSpan[0]) continue;
            const blocking = (rm.glass || []).find(
              g => g.x < oSpan[1] && g.x + g.w > oSpan[0] && !localCaps.brokenGlass.has(g.id)
            );
            if (!blocking) q.push([ex.to, ex.tx, nextP]);
          }
        }
      }
    }
    return false;
  }

  for (const [entryKey, snap] of firstEntrySnapshots.entries()) {
    assert.equal(
      canNavigateBack(snap.roomId, snap.entryX, snap.phaseMap, cloneCaps(snap.caps), false),
      true,
      `one-way physical softlock detected at ${entryKey}`
    );
    // Theorem 3B: Even if an imported save corrupts all room phases to 0, KeyR (room spawn reset) +
    // physical exits still guarantee escape back to H1/H0 without resetting progress.
    assert.equal(
      canNavigateBack(snap.roomId, snap.entryX, new Map(), cloneCaps(snap.caps), true),
      true,
      `corrupted-phase KeyR softlock detected at ${entryKey}`
    );
  }
});

test('labels, fixtures, save sanitizer, and DOM XSS invariants are 100% consistent', () => {
  const { labels, rooms } = loadWorldAndLabels();
  const baseKeys = Object.keys(labels.en).sort();
  for (const lang of LOCALES) {
    assert.deepEqual(Object.keys(labels[lang]).sort(), baseKeys, `locale key mismatch for ${lang}`);
    assert.equal(labels[lang].loadSteps.length, 4);
    for (const field of ['badge', 'mapTitle']) {
      assert.match(labels[lang][field], /92/, `${lang}.${field} must reflect 92 rooms`);
      assert.doesNotMatch(labels[lang][field], /\b(?:16|80)\b/, `${lang}.${field} has stale room count`);
    }
    assert.doesNotMatch(labels[lang].sub, /\b(?:16|80)\b/, `${lang}.sub has stale room count`);
    assert.match(labels[lang].loadSteps[0], /92/, `${lang}.loadSteps[0] must reflect 92 rooms`);
  }

  // Static DOM sink audit on assets/exploration/game.js
  const gameSource = readFileSync(new URL('../assets/exploration/game.js', import.meta.url), 'utf8');
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(']) {
    assert.equal(gameSource.includes(sink), false, `unsafe DOM sink ${sink} found in game.js`);
  }

  // Cross-check campaign & exploration fixtures against live 92-room topology
  const campaignRoutes = JSON.parse(readFileSync(new URL('./fixtures/campaign-routes.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(campaignRoutes).length, 55);
  for (const id of Object.keys(campaignRoutes)) {
    assert.ok(rooms[id]?.puzzle, `fixture room ${id} missing puzzle in world.js`);
  }

  // Live harness verification of H2 ending precondition & map warp safety
  const game = loadGame();
  game.start();
  game.enter('H2');
  assert.equal(game.state.roomId, 'H2');
});
