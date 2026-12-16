/**
 * Architecture invariants. If one fails, do not "fix" the test — fix the code (see AGENTS.md).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const ROOT = process.cwd();
function files(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.(ts|html|css|md|json|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
const SRC = files(path.join(ROOT, 'src'));
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');
const read = (p: string) => fs.readFileSync(p, 'utf8');

test('INV-1: secrets are opened in one place only', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /\bunseal\(/.test(read(f))).map(rel).sort();
  assert.deepEqual(users, ['src/server/ingest/connections.ts', 'src/server/util/seal.ts']);
});

test('INV-1: API routes and the web client never touch sealed secrets', () => {
  for (const f of SRC.filter((x) => /src\/(web|server\/api)\//.test(rel(x)))) {
    assert.doesNotMatch(read(f), /\bunseal\b|authHeader\(/, rel(f));
  }
});

test('INV-2: the Atlassian client only reads (GET)', () => {
  const t = read(path.join(ROOT, 'src/server/ingest/atlassian.ts'));
  assert.doesNotMatch(t, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
  assert.doesNotMatch(t, /safeFetch\([^)]*method/);
});

test('INV-2: the Salesforce client only reads (GET); its one POST is the OAuth token exchange', () => {
  const t = read(path.join(ROOT, 'src/server/grounding/salesforce.ts'));
  assert.doesNotMatch(t, /method:\s*'(PUT|PATCH|DELETE)'/);
  const posts = [...t.matchAll(/method:\s*'POST'/g)];
  assert.equal(posts.length, 1);
  const line = t.split('\n').find((l) => /method:\s*'POST'/.test(l))!;
  assert.match(line, /\/services\/oauth2\/token/);
  assert.doesNotMatch(t, /sobjects\/[^'`]*`[^)]*method/);
});

test('INV-3: only the model gateway calls the model', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /chat\/completions/.test(read(f))).map(rel);
  assert.deepEqual(users, ['src/server/llm/gateway.ts']);
});

test('INV-4: stage markers are written only by the gate steps', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /'active', 'stage\d\.json'/.test(read(f)) && /writeJson\(job\.k\('active'/.test(read(f))).map(rel).sort();
  assert.deepEqual(users, ['src/server/pipeline/stage1.ts', 'src/server/pipeline/stage2.ts', 'src/server/pipeline/stage3.ts', 'src/server/pipeline/stage4.ts', 'src/server/pipeline/stage5.ts']);
});

test('the web client uses no inline event handlers (the CSP forbids them)', () => {
  for (const f of SRC.filter((x) => rel(x).startsWith('src/web/'))) assert.doesNotMatch(read(f), /\son(click|change|submit|input|load)=/i, rel(f));
});

test('no names of real companies, products or people in the repository', () => {
  // Stored encoded so this file does not itself contain the words it forbids.
  const banned: [string, string][] = [
    ['SVFWSUE=', 'i'],
    ['T0NF', ''],
    ['SU1TIEhlYWx0aA==', 'i'],
    ['aW1zaGVhbHRo', 'i'],
    ['U2l2YQ==', 'i'],
    ['bWNvdXRwdXQ=', 'i'],
    ['QU5EUk9NRURB', 'i'],
    ['SENQL08=', 'i'],
    ['dXBhc2FyYXRoaQ==', 'i'],
  ].map(([b, f]) => [Buffer.from(b, 'base64').toString('utf8'), f]);
  const all = [...SRC, ...files(path.join(ROOT, 'docs')), ...files(path.join(ROOT, 'test')).filter((f) => !f.endsWith('invariants.test.ts')), ...['README.md', 'AGENTS.md', 'package.json', 'wiki.config.example.json'].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f))];
  for (const f of all) {
    const t = read(f);
    for (const [w, flags] of banned) assert.doesNotMatch(t, new RegExp(`\\b${w.replace(/[/]/g, '\\/')}\\b`, flags), `${rel(f)} mentions a forbidden name`);
  }
});
