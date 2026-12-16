import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function assertAcyclicWebChunks(assetsDir) {
  if (!existsSync(assetsDir)) return;
  const files = readdirSync(assetsDir).filter((file) => file.endsWith('.js'));
  const graph = new Map();
  for (const file of files) {
    const code = readFileSync(join(assetsDir, file), 'utf8');
    const imports = [
      ...code.matchAll(/(?:import|export)\s*(?:[^"']*from\s*)?["']\.\/([^"']+\.js)["']/g),
    ].map((match) => match[1]);
    graph.set(file, [...new Set(imports)]);
  }
  const visiting = new Set();
  const visited = new Set();
  function dfs(node, stack) {
    if (visiting.has(node)) {
      throw new Error(`Circular web chunk dependency detected: ${[...stack, node].join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) dfs(next, [...stack, node]);
    visiting.delete(node);
    visited.add(node);
  }
  for (const file of files) dfs(file, []);
}

assertAcyclicWebChunks(join(process.cwd(), 'apps/web/dist/assets'));

const databaseUrl =
  process.env.SMOKE_DATABASE_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('smoke-dist requires SMOKE_DATABASE_URL, TEST_DATABASE_URL, or DATABASE_URL');
  process.exit(1);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to reserve an ephemeral port'));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const port = await freePort();
const dataDir = mkdtempSync(join(tmpdir(), 'mcp-smoke-dist-'));
const origin = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/dist/index.mjs'], {
  env: {
    ...process.env,
    DATABASE_URL: databaseUrl,
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_URL: origin,
    WEB_ORIGIN: origin,
    DATA_DIR: dataDir,
    AUTO_MIGRATE: 'true',
    NODE_ENV: 'production',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (chunk) => {
  stdout += chunk;
});
child.stderr.on('data', (chunk) => {
  stderr += chunk;
});

try {
  let healthy = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`Bundled server exited early with code ${child.exitCode}`);
    }
    try {
      const health = await fetch(`${origin}/health`);
      if (health.ok) {
        const xcto = health.headers.get('x-content-type-options');
        const rp = health.headers.get('referrer-policy');
        const xfo = health.headers.get('x-frame-options');
        if (xcto !== 'nosniff' || rp !== 'no-referrer' || xfo !== 'DENY') {
          throw new Error(
            `Unexpected security headers on /health: ${JSON.stringify({ xcto, rp, xfo })}`,
          );
        }
        const api = await fetch(`${origin}/api/v1/me`);
        if (api.status !== 401 || api.headers.get('cache-control') !== 'no-store') {
          throw new Error(
            `Unexpected /api/v1/me response: status=${api.status}, cache-control=${api.headers.get('cache-control')}`,
          );
        }
        healthy = true;
        break;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unexpected ')) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!healthy) throw new Error('Timed out waiting for bundled server /health');

  const shutdownStart = Date.now();
  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Graceful SIGTERM shutdown exceeded 5s')),
      5000,
    );
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  if (exitCode !== 0) throw new Error(`Expected exit code 0 on SIGTERM, got ${exitCode}`);
  console.log(`Bundled dist smoke OK (port=${port}, shutdownMs=${Date.now() - shutdownStart})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (stdout) console.error('STDOUT:\n' + stdout);
  if (stderr) console.error('STDERR:\n' + stderr);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(dataDir, { recursive: true, force: true });
}
