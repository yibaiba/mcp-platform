import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { connectorTargets } from '../packages/contracts/src/connectorDistribution.ts';
import { readMetadata } from './connector-packaging/metadata.mjs';
const execFileAsync = promisify(execFile);
const { version } = readMetadata();
if (!process.argv.includes('--assets-built'))
  execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['--filter', 'web', 'build:local'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit', timeout: 60_000 },
  );
const root = fileURLToPath(new URL('../connector/', import.meta.url));
// Refuse to distribute a CLI whose standalone management page was not built.
readFileSync(join(root, 'internal/localhttp/assets/index.html'));
mkdirSync(join(root, 'bin'), { recursive: true });
const sums = new Array(connectorTargets.length);
const concurrency = Math.min(3, connectorTargets.length);
let cursor = 0;
async function worker() {
  for (;;) {
    const index = cursor++;
    if (index >= connectorTargets.length) return;
    const { os: GOOS, arch: GOARCH, filename: name } = connectorTargets[index];
    const output = join(root, 'bin', name);
    await execFileAsync(
      'go',
      [
        'build',
        '-trimpath',
        `-ldflags=-X mcplatform/connector/internal/agent.Version=${version}`,
        '-o',
        output,
        './cmd/connector',
      ],
      {
        cwd: root,
        env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: '0' },
        timeout: 180_000,
      },
    );
    sums[index] = `${createHash('sha256').update(readFileSync(output)).digest('hex')}  ${name}`;
    console.log(`Built ${name}`);
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
writeFileSync(join(root, 'bin', 'SHA256SUMS'), `${sums.join('\n')}\n`);
