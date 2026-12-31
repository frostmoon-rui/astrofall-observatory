import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createArena, TICK } from '../co-op/arena.mjs';
import { createMotion } from '../co-op/motion.mjs';
import { createGameServer } from '../co-op/server.mjs';

const ALL_MODES = ['relay', 'runner', 'jump', 'platform', 'gravity', 'tanks', 'brawl', 'comets'];

async function withServer(fn) {
  const server = createGameServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    await fn(port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function rawUpgrade(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      if (buf.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(buf.split('\r\n')[0]);
      }
    });
    socket.on('end', () => resolve(buf.split('\r\n')[0] || 'CLOSED'));
    socket.on('error', reject);
  });
}

test('HTTP server sets strict CSP and X-Frame-Options and rejects unsafe methods', async () => {
  await withServer(async port => {
    const getResp = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/co-op/`, resolve).on('error', reject);
    });
    assert.equal(getResp.statusCode, 200);
    assert.equal(getResp.headers['x-content-type-options'], 'nosniff');
    assert.equal(getResp.headers['x-frame-options'], 'DENY');
    assert.match(getResp.headers['content-security-policy'] || '', /default-src 'self'/);
    getResp.resume();

    const postResp = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/co-op/`, { method: 'POST' }, resolve);
      req.on('error', reject);
      req.end('x');
    });
    assert.equal(postResp.statusCode, 405);
    postResp.resume();
  });
});

test('50 malformed WebSocket Upgrade handshakes leak zero rooms and never cause 503 DoS', async () => {
  await withServer(async port => {
    // Missing Host + Origin: http://undefined bypass attempt must return 403
    const missingHost = await rawUpgrade(port, '/co-op/socket/relay/room-hostless', {
      Origin: 'http://undefined',
    });
    assert.match(missingHost, /403/);

    // Cross-origin upgrade must return 403
    const crossOrigin = await rawUpgrade(port, '/co-op/socket/relay/room-cross', {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example.org',
    });
    assert.match(crossOrigin, /403/);

    // Prototype key as room code ('constructor' matches [a-z0-9-]{3,24}!) must be rejected with 400
    const protoRoom = await rawUpgrade(port, '/co-op/socket/relay/constructor', {
      Host: `127.0.0.1:${port}`,
    });
    assert.match(protoRoom, /400/);

    // Unexpected query parameter smuggling must return 400
    const badQuery = await rawUpgrade(port, '/co-op/socket/relay/room-query?region=apac&extra=1', {
      Host: `127.0.0.1:${port}`,
    });
    assert.match(badQuery, /400/);

    // Send 50 malformed upgrades (missing Sec-WebSocket-Key) across 50 distinct room codes (cap is 40).
    // Previously, rooms were allocated before handleUpgrade(), permanently bricking the server at 40!
    for (let i = 0; i < 50; i++) {
      const code = `bad-hs-${String(i).padStart(3, '0')}`;
      const status = await rawUpgrade(port, `/co-op/socket/relay/${code}`, {
        Host: `127.0.0.1:${port}`,
        'Sec-WebSocket-Version': '13',
      });
      assert.match(status, /400/);
    }

    // Legitimate client must still connect cleanly right afterward!
    const ws = new WebSocket(`ws://127.0.0.1:${port}/co-op/socket/relay/clean-room`);
    const [rawWelcome] = await once(ws, 'message');
    const welcome = JSON.parse(rawWelcome.toString());
    assert.equal(welcome.type, 'welcome');
    assert.equal(typeof welcome.id, 'string');
    ws.close();
    await once(ws, 'close');
  });
});

test('WebSocket protocol enforces 256-byte maxPayload, 40 msg/s flood cutoff, plain-object filter, and room isolation', async () => {
  await withServer(async port => {
    const base = `ws://127.0.0.1:${port}/co-op/socket`;

    // 1. Oversized payload (> 256 bytes) is immediately closed with 1009
    const bigWs = new WebSocket(`${base}/relay/oversize-room`);
    await once(bigWs, 'open');
    bigWs.send(JSON.stringify({ axis: 1, pad: 'x'.repeat(400) }));
    const [bigCode] = await once(bigWs, 'close');
    assert.equal(bigCode, 1009);

    // 2. Message flood (> 40 msgs/sec) closes with 1008 and rejects subsequent frames
    const floodWs = new WebSocket(`${base}/relay/flood-room`);
    await once(floodWs, 'open');
    for (let i = 0; i < 52; i++) {
      if (floodWs.readyState === WebSocket.OPEN) {
        floodWs.send(JSON.stringify({ axis: 1, seq: i + 1 }));
      }
    }
    const [floodCode] = await once(floodWs, 'close');
    assert.equal(floodCode, 1008);

    // 3. Binary frames, invalid JSON, arrays, and __proto__ payloads do not crash or pollute room
    const roomA = new WebSocket(`${base}/relay/isolated-room`);
    const roomApac = new WebSocket(`${base}/relay/isolated-room?region=apac`);
    const stateA = [];
    const stateApac = [];
    let idA = null;
    let idApac = null;

    roomA.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') idA = msg.id;
      else stateA.push(msg);
    });
    roomApac.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') idApac = msg.id;
      else stateApac.push(msg);
    });

    await Promise.all([once(roomA, 'open'), once(roomApac, 'open')]);

    // Binary frames are explicitly rejected with 1003
    const binWs = new WebSocket(`${base}/relay/binary-room`);
    await once(binWs, 'open');
    binWs.send(Buffer.from([0xff, 0x00, 0xfe, 0x01]));
    const [binCode] = await once(binWs, 'close');
    assert.equal(binCode, 1003);

    // Send adversarial text frames on roomA
    roomA.send('{malformed-json');
    roomA.send('null');
    roomA.send('[1, 2, 3]');
    roomA.send('{"__proto__":{"polluted":true},"axis":1}');
    roomA.send('{"constructor":{"prototype":{"polluted":true}},"axis":1}');
    assert.equal(({}).polluted, undefined);

    // Wait for snapshots and prove strict isolation between global and APAC rooms + unaltered x=42 after bad inputs
    for (let i = 0; i < 40 && (!stateA.length || !stateApac.length); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(idA && idApac && idA !== idApac);
    assert.equal(stateA.at(-1).players.length, 1);
    assert.equal(stateApac.at(-1).players.length, 1);
    assert.equal(stateA.at(-1).players[0].id, idA);
    assert.equal(stateApac.at(-1).players[0].id, idApac);
    assert.equal(stateA.at(-1).players[0].x, 42, 'prototype-Bearing payloads must be ignored');

    // Valid movement still works cleanly after fuzz frames, and reconnect to an existing room preserves room state
    roomA.send(JSON.stringify({ axis: 1, seq: 1 }));
    const peerA2 = new WebSocket(`${base}/relay/isolated-room`);
    await once(peerA2, 'open');
    for (let i = 0; i < 30 && stateA.at(-1)?.players.length !== 2; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(stateA.at(-1).players.length, 2);
    assert.ok(stateA.at(-1).players[0].x > 42);

    roomA.close();
    peerA2.close();
    roomApac.close();
    await Promise.all([once(roomA, 'close'), once(peerA2, 'close'), once(roomApac, 'close')]);
  });
});

test('all 8 arena modes resist NaN/Infinity/0/spike dt, prototype player IDs, out-of-order seq, and NaN motion snapshots', () => {
  assert.throws(() => createArena('__proto__'), RangeError);
  assert.throws(() => createArena('unknown-mode'), RangeError);

  for (const mode of ALL_MODES) {
    const arena = createArena(mode, ['bad-resume']);
    assert.equal(arena.join('__proto__'), false);
    assert.equal(arena.join('constructor'), false);
    assert.equal(arena.join('prototype'), false);
    assert.equal(arena.join(''), false);
    assert.equal(arena.join('x'.repeat(80)), false);
    assert.equal(arena.join('p1'), true);
    assert.equal(arena.join('p2'), true);

    // Fuzz inputs with NaN, Infinity, objects, arrays, and replayed sequence numbers
    arena.input('p1', null);
    arena.input('p1', [1, 2]);
    arena.input('p1', { axis: NaN, vertical: Infinity, jump: 'yes', link: 1, act: {}, seq: 5 });
    arena.step(0);
    arena.step(-1);
    arena.step(NaN);
    arena.step(Infinity);
    // Huge 10-second lag spike must be clamped to <= 0.1s (no wall tunneling or NaN velocities)
    arena.input('p1', { axis: 1, jump: true, seq: 6 });
    arena.step(10.0);
    // Replayed seq <= 6 must be rejected
    arena.input('p1', { axis: -1, jump: false, seq: 4 });
    arena.step(TICK);

    const snap = arena.snapshot();
    assert.ok(Number.isFinite(snap.clock) && snap.clock > 0 && snap.clock < 0.25);
    for (const p of snap.players) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${mode} non-finite position`);
      assert.ok(Number.isFinite(p.vx), `${mode} non-finite vx`);
      if (!p.bot && p.id === 'p1') {
        assert.equal(p.ack, 6, `${mode} accepted replayed seq`);
      }
    }
    if (mode === 'relay') {
      // Relay gate at x = 818 must never be tunneled past even on a 10s dt spike
      const p1 = snap.players.find(p => p.id === 'p1');
      assert.ok(p1.x < 818, `relay player tunneled past closed gate: x=${p1.x}`);
    }

    // Verify client-side prediction & createMotion resist corrupted/NaN snapshots
    const motion = createMotion();
    motion.push(null, 10, 'p1');
    motion.push({ mode: '__proto__', clock: 1, players: [] }, 10, 'p1');
    motion.push({ mode, clock: NaN, players: snap.players }, 10, 'p1');
    assert.equal(motion.sample(16, 'p1'), null);

    motion.push(
      {
        ...snap,
        players: [
          ...snap.players,
          { id: 'corrupt-peer', x: NaN, y: Infinity, vx: NaN, vy: -Infinity, ground: true, spawnId: 1 },
        ],
      },
      20,
      'p1'
    );
    motion.control({ axis: 1, jump: true, link: false }, 25);
    const rendered = motion.sample(36, 'p1');
    assert.ok(rendered);
    assert.equal(rendered.players.some(p => p.id === 'corrupt-peer'), false);
    for (const rp of rendered.players) {
      assert.ok(Number.isFinite(rp.x) && Number.isFinite(rp.y), `${mode} motion produced NaN coordinates`);
    }
  }
});
