import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const textExtensions = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest', '.md', '.yml', '.yaml', '.txt', '.sh']);

function read(rel) {
  return readFileSync(join(root, rel), 'utf8');
}

function exists(rel) {
  return existsSync(join(root, rel));
}

function isText(rel) {
  const ext = rel.slice(rel.lastIndexOf('.'));
  return textExtensions.has(ext);
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function localReferences(html) {
  const refs = [];
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const raw = match[1];
    if (/^(?:https?:|data:|mailto:|#|\/)/.test(raw)) continue;
    refs.push(raw.split(/[?#]/)[0]);
  }
  return refs;
}

test('manifest.webmanifest exists, parses, and every icon resolves to a file', () => {
  assert.ok(exists('manifest.webmanifest'), 'manifest.webmanifest is missing');
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.name.length > 0);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'no icons declared');
  for (const icon of manifest.icons) {
    const rel = icon.src.replace(/^\.\//, '');
    assert.ok(exists(rel), 'manifest icon missing on disk: ' + icon.src);
    assert.equal(icon.type, 'image/png');
  }
});

test('entry pages reference only files that exist on disk', () => {
  const pages = ['index.html', 'co-op/index.html', 'classic/index.html'];
  for (const page of pages) {
    assert.ok(exists(page), 'missing entry page: ' + page);
    const base = dirname(page);
    for (const ref of localReferences(read(page))) {
      const rel = join(base, ref);
      assert.ok(exists(rel), page + ' references a missing file: ' + ref);
    }
  }
});

test('sw.js precache list resolves to existing local assets', () => {
  assert.ok(exists('sw.js'), 'sw.js is missing');
  const source = read('sw.js');
  const match = source.match(/assetPaths\s*=\s*(\[[^\]]*\])/s);
  assert.ok(match, 'sw.js must declare an assetPaths array');
  const paths = [...match[1].matchAll(/"\.\/([^"]+)"/g)].map(entry => entry[1]);
  assert.ok(paths.length >= 8, 'unexpectedly few precached assets');
  for (const rel of paths) {
    assert.ok(exists(rel), 'sw.js precaches a missing asset: ' + rel);
  }
});

test('every tests/fixtures JSON file parses and keeps its expected structure', () => {
  const fixtureDir = join(root, 'tests', 'fixtures');
  const files = readdirSync(fixtureDir).filter(name => name.endsWith('.json'));
  assert.ok(files.length > 0, 'no JSON fixtures found');
  for (const name of files) {
    const parsed = JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
    assert.equal(typeof parsed, 'object', name + ' must hold a JSON object');
    assert.ok(!Array.isArray(parsed), name + ' must not be an array');
    assert.ok(Object.keys(parsed).length > 0, name + ' must not be empty');
  }
  const campaign = JSON.parse(readFileSync(join(fixtureDir, 'campaign-routes.json'), 'utf8'));
  for (const [room, codes] of Object.entries(campaign)) {
    assert.ok(Array.isArray(codes) && codes.length > 0, 'campaign route ' + room + ' is empty');
    assert.ok(codes.every(Number.isInteger), 'campaign route ' + room + ' has non-integer moves');
  }
  const exploration = JSON.parse(readFileSync(join(fixtureDir, 'exploration-routes.json'), 'utf8'));
  for (const [section, routes] of Object.entries(exploration)) {
    assert.ok(Array.isArray(routes) && routes.length > 0, 'exploration section ' + section + ' is empty');
    for (const route of routes) {
      assert.equal(typeof route.name, 'string');
      assert.equal(typeof route.id, 'string');
      assert.equal(typeof route.to, 'string');
      if (route.moves !== undefined) {
        assert.ok(Array.isArray(route.moves) && route.moves.every(Number.isInteger), 'bad moves in ' + route.name);
      }
      if (route.warp !== undefined) assert.equal(typeof route.warp, 'boolean');
    }
  }
});

test('source and assets contain no local paths, private LAN IPs, or secrets', () => {
  // Each rule is a detector pair; the violations list must stay empty.
  const rules = [
    { name: 'private LAN address (RFC 1918)', re: /(^|[^\d.])((10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3})([^\d.]|$)/ },
    { name: 'Windows drive path', re: /(?:^|[^A-Za-z0-9])([A-Za-z]):[\\/]/ },
    { name: 'home directory path', re: /[\\/](?:home|Users)[\\/][\w.-]+/ },
    { name: 'concrete user assignment', re: /(?:^|[^A-Za-z])(?:user|username)\s*=\s*[a-z][a-z0-9_-]{2,}/i },
    { name: 'key-like identifier', re: /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)/i },
    { name: 'token fingerprint', re: /(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/ },
    { name: 'hardcoded password', re: /password\s*[:=]\s*["'][^"']+["']/i },
  ];
  const violations = [];
  for (const file of walk(root)) {
    const rel = file.slice(root.length).replaceAll('\\', '/');
    // Skip the detector file itself and the generated lockfile metadata.
    if (rel === 'tests/integrity.test.mjs' || rel === 'package-lock.json' || !isText(rel)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const { name, re } of rules) {
        if (re.test(line)) violations.push(rel + ':' + (index + 1) + ' ' + name);
      }
    });
  }
  assert.deepEqual(violations, [], 'privacy scan found violations');
});
