import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { Router } from './api/http';
import { routes } from './api/routes';
import { createUser, updateUser } from './auth';
import { defaults, loadConfig, type Loaded } from './config';
import { type Ctx, makeCtx } from './context';
import { DEMO_ADMIN, seedDemo } from './demo';
import { promote } from './pack/build';
import { recoverRuns, startRun, waitForRun } from './pipeline/run';
import { AtlassianSim } from './sim/atlassian';
import { log } from './util/misc';
import { generateKeys } from './util/seal';

/**
 * Command line:
 *   forgewiki init                          write wiki.config.json and .env.example, create keys and the first admin
 *   forgewiki start                         the web server and pipeline (one process)
 *   forgewiki user add <name> [--admin|--viewer]   |   forgewiki user reset <name>
 *   forgewiki demo [--port 8090] [--reset]  self-contained demo: invented products, built-in Confluence/Jira simulator
 */

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : 'true') : undefined;
};
const oneTime = () => `Fw-${crypto.randomBytes(6).toString('base64url')}${Math.floor(Math.random() * 90 + 10)}`;

function prepare(loaded: Loaded): Ctx {
  const ctx = makeCtx(loaded);
  if (generateKeys(ctx.keys)) log('info', `Created the sealing key pair in ${path.dirname(ctx.keys.publicKey)}. Back up the private key: without it, saved connection tokens cannot be read.`);
  recoverRuns(ctx);
  return ctx;
}

async function serve(ctx: Ctx, port = ctx.cfg.server.port, host = ctx.cfg.server.host): Promise<http.Server> {
  const r = new Router(ctx, path.join(__dirname, 'web'));
  routes(r, ctx);
  const server = http.createServer((req, res) => void r.handle(req, res));
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  log('info', `Forge Wiki on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}${ctx.cfg.server.https ? '' : ' (plain HTTP: use only on an intranet or VPN)'} — model: ${ctx.cfg.llm.provider}`);
  return server;
}

async function demo(): Promise<void> {
  const dir = path.resolve(flag('dir') ?? 'demo-data');
  if (flag('reset')) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const sim = new AtlassianSim();
  const simPort = await sim.listen(Number(flag('sim-port') ?? 0));
  const loaded: Loaded = { cfg: { ...defaults, dataDir: dir, server: { ...defaults.server, host: '127.0.0.1', port: Number(flag('port') ?? 8090) }, llm: { ...defaults.llm, provider: 'demo' } }, home: dir, file: path.join(dir, 'wiki.config.json') };
  const ctx = prepare(loaded);
  const seeded = seedDemo(ctx, simPort);
  await serve(ctx);
  log('info', `Demo: sign in as ${DEMO_ADMIN.username} / ${DEMO_ADMIN.password}. Confluence/Jira simulator on http://127.0.0.1:${simPort}. Data in ${dir}`);
  if (seeded) {
    const run = startRun(ctx, seeded.kbId, 'admin', [1, 2, 3, 4, 5]);
    log('info', `Demo: started wave ${run.id} for "Lumen Events". Open the site to watch it.`);
    // Promote version 1.0 once the wave has finished, so the pack and the agent API have something to serve.
    void waitForRun(run.id).then(() => {
      try {
        const v = promote(ctx, seeded.kbId, 'admin', { note: 'Demo: first wave' });
        log('info', `Demo: promoted version ${v.manifest.version} (knowledge pack and agent API ready).`);
      } catch (e) {
        log('warn', `Demo: not promoted: ${(e as Error).message}`);
      }
    });
  }
}

function init(): void {
  const file = path.resolve(flag('config') ?? 'wiki.config.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify({ ...defaults, llm: { ...defaults.llm, provider: 'azure' } }, null, 2) + '\n');
    log('info', `Wrote ${file}. Review it (port, allowedNetworks, budget).`);
  }
  const envEx = path.join(path.dirname(file), '.env.example');
  if (!fs.existsSync(envEx))
    fs.writeFileSync(
      envEx,
      ['# Copy to .env, fill in, and restrict it to the service account.', 'AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com', 'AZURE_OPENAI_CHAT_DEPLOYMENT_NAME=<deployment>', 'OPENAI_API_VERSION=2024-10-21', 'AZURE_TENANT_ID=', 'AZURE_CLIENT_ID=', 'AZURE_CLIENT_SECRET=', '# or instead of the service principal: AZURE_OPENAI_API_KEY=', ''].join('\n'),
    );
  const ctx = prepare(loadConfig(file));
  if (!ctx.store.exists('users.json')) {
    const pw = oneTime();
    createUser(ctx, { username: 'admin', displayName: 'Administrator', password: pw, role: 'admin' });
    log('info', `First administrator: admin / ${pw}  (must be changed at first sign-in)`);
  }
}

async function main(): Promise<void> {
  const cmd = args[0] ?? 'start';
  if (cmd === 'demo') return demo();
  if (cmd === 'init') return init();
  const ctx = prepare(loadConfig(flag('config')));
  if (cmd === 'user') {
    const name = args[2];
    if (!name) throw new Error('Usage: forgewiki user add|reset <name>');
    const pw = oneTime();
    if (args[1] === 'add') createUser(ctx, { username: name, password: pw, role: flag('admin') ? 'admin' : flag('viewer') ? 'viewer' : 'editor' });
    else if (args[1] === 'reset') updateUser(ctx, name, { password: pw, mustChange: true });
    else throw new Error('Usage: forgewiki user add|reset <name>');
    log('info', `One-time password for ${name}: ${pw}`);
    return;
  }
  if (cmd === 'start') {
    await serve(ctx);
    return;
  }
  throw new Error(`Unknown command "${cmd}". Commands: init, start, user add|reset, demo.`);
}

main().catch((e) => {
  log('error', (e as Error).message);
  process.exit(1);
});
