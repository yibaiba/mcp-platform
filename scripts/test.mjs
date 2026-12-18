import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function latestMtimeMs(dir, skipDirs = new Set()) {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      const nested = latestMtimeMs(join(dir, entry.name), skipDirs);
      if (nested > latest) latest = nested;
    } else if (entry.isFile()) {
      const mtime = statSync(join(dir, entry.name)).mtimeMs;
      if (mtime > latest) latest = mtime;
    }
  }
  return latest;
}

const requested = process.argv.slice(2);
const connectorDir = fileURLToPath(new URL('../connector/', import.meta.url));
const connectorBinary = join(connectorDir, 'bin/connector');
const connectorDependentPattern =
  /(device|connector|localManagement|localSync|bundlesDevice|bundleLocal|sshAccess|network|packageUpdates|installLinks|shares|teamShare|clientExport|workspace|catalogAdapters|connectionBudget|degradedConnections|legacyInteractions|manifestsLifecycle|upstreamOAuth)/i;
const binaryStale =
  !existsSync(connectorBinary) ||
  latestMtimeMs(connectorDir, new Set(['bin'])) > statSync(connectorBinary).mtimeMs;
const needsConnectorBuild =
  process.env.FORCE_CONNECTOR_BUILD === '1' ||
  requested.length === 0 ||
  (requested.some((arg) => connectorDependentPattern.test(arg)) && binaryStale);

if (needsConnectorBuild) {
  execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['--filter', 'web', 'build:local'],
    {
      stdio: 'inherit',
      timeout: 60_000,
    },
  );
  // Build the actual connector before starting the hard-timed backend test process.
  execFileSync('go', ['build', '-o', 'bin/connector', './cmd/connector'], {
    cwd: new URL('../connector/', import.meta.url),
    stdio: 'inherit',
    timeout: 60_000,
  });
}
const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const testEnv = process.env.TEST_DATABASE_URL
  ? { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL }
  : process.env;
if (process.env.TEST_DATABASE_URL) {
  console.log('Using TEST_DATABASE_URL for backend test processes');
}
function runGroup(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['exec', 'vitest', 'run', ...args], {
      stdio: 'inherit',
      env: testEnv,
      detached: process.platform !== 'win32',
    });
    const timeout = setTimeout(() => {
      console.error('Backend test group exceeded the hard 60-second timeout');
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    }, 60_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(code ?? 1);
    });
  });
}

// Core, Pi and protocol integration each retain their own hard timeout.
const groups = requested.length
  ? [requested]
  : [
      [
        '--exclude',
        'tests/workspace*.test.ts',
        '--exclude',
        'tests/pi.test.ts',
        '--exclude',
        'tests/catalog*.test.ts',
        '--exclude',
        'tests/apps.test.ts',
        '--exclude',
        'tests/*Interactions.test.ts',
        '--exclude',
        'tests/interactions.test.ts',
        '--exclude',
        'tests/openapi*.test.ts',
        '--exclude',
        'tests/sessionIsolation.test.ts',
        '--exclude',
        'tests/lifecycle.test.ts',
        '--exclude',
        'tests/upstreamOAuth.test.ts',
        '--exclude',
        'tests/connectionBudget.test.ts',
        '--exclude',
        'tests/users.test.ts',
        '--exclude',
        'tests/loginProviders.test.ts',
        '--exclude',
        'tests/activity*.test.ts',
        '--exclude',
        'tests/shares*.test.ts',
        '--exclude',
        'tests/teamShare*.test.ts',
        '--exclude',
        'tests/core.test.ts',
        '--exclude',
        'tests/openapiOAuth.test.ts',
        '--exclude',
        'tests/mcpReliability.test.ts',
        '--exclude',
        'tests/stdioSandbox.test.ts',
        '--exclude',
        'tests/toolFilter.test.ts',
        '--exclude',
        'tests/rateLimit.test.ts',
        '--exclude',
        'tests/degradedConnections.test.ts',
        '--exclude',
        'tests/manifests*.test.ts',
        '--exclude',
        'tests/projection.test.ts',
        '--exclude',
        'tests/market.test.ts',
        '--exclude',
        'tests/discovery.test.ts',
        '--exclude',
        'tests/rest.test.ts',
        '--exclude',
        'tests/vectorSearch.test.ts',
        '--exclude',
        'tests/runtimeMetrics.test.ts',
        '--exclude',
        'tests/cliAuth.test.ts',
        '--exclude',
        'tests/resultPresentation.test.ts',
        '--exclude',
        'tests/localManagement.test.ts',
        '--exclude',
        'tests/sshAccess.test.ts',
        '--exclude',
        'tests/packageUpdates.test.ts',
        '--exclude',
        'tests/platformUpdates.test.ts',
        '--exclude',
        'tests/network*.test.ts',
        '--exclude',
        'tests/connector*.test.ts',
        '--exclude',
        'tests/devices.test.ts',
        '--exclude',
        'tests/deviceAuth.test.ts',
        '--exclude',
        'tests/library.test.ts',
        '--exclude',
        'tests/bundle*.test.ts',
        '--exclude',
        'tests/autoMigrate.test.ts',
        '--exclude',
        'tests/guardrails*.test.ts',
        '--exclude',
        'tests/securityHardening.test.ts',
        '--exclude',
        'tests/skill*.test.ts',
        '--exclude',
        'tests/sftp*.test.ts',
        '--exclude',
        'tests/sshStdio.test.ts',
        '--exclude',
        'tests/importBatch.test.ts',
        '--exclude',
        'tests/packageUpgrade.test.ts',
        '--exclude',
        'tests/phase3Ecosystem.test.ts',
        '--exclude',
        'tests/overviewTelemetry.test.ts',
        '--exclude',
        'tests/discoveryLexical.test.ts',
        '--exclude',
        'tests/clientExport.test.ts',
        '--exclude',
        'tests/marketRegistry.test.ts',
        '--exclude',
        'tests/marketSources.test.ts',
      ],
      [
        'tests/guardrails.test.ts',
        'tests/guardrailsQuotaCircuit.test.ts',
        'tests/securityHardening.test.ts',
      ],
      [
        'tests/skillsAndCodeMode.test.ts',
        'tests/skillDiscovery.test.ts',
        'tests/skillUpdates.test.ts',
      ],
      [
        'tests/packageUpgrade.test.ts',
        'tests/phase3Ecosystem.test.ts',
        'tests/overviewTelemetry.test.ts',
        'tests/discoveryLexical.test.ts',
        'tests/clientExport.test.ts',
      ],
      [
        'tests/sftpMcp.test.ts',
        'tests/sftpAdapter.test.ts',
        'tests/sshStdio.test.ts',
        'tests/importBatch.test.ts',
        'tests/marketRegistry.test.ts',
        'tests/marketSources.test.ts',
      ],
      [
        'tests/network.test.ts',
        'tests/networkGit.test.ts',
        'tests/networkAuth.test.ts',
        'tests/networkRunners.test.ts',
      ],
      [
        'tests/connectorDistribution.test.ts',
        'tests/connectorInstaller.test.ts',
        'tests/connectorPresets.test.ts',
      ],
      ['tests/devices.test.ts', 'tests/deviceAuth.test.ts'],
      ['tests/library.test.ts', 'tests/bundles.test.ts', 'tests/bundlesDevice.test.ts'],
      ['tests/bundleLifecycle.test.ts', 'tests/bundleLocal.test.ts', 'tests/bundleCleanup.test.ts'],
      [
        'tests/workspacePermissions.test.ts',
        'tests/workspaceIdentity.test.ts',
        'tests/workspaceHandoffs.test.ts',
        'tests/workspaceExternalTools.test.ts',
      ],
      [
        'tests/vectorSearch.test.ts',
        'tests/runtimeMetrics.test.ts',
        'tests/resultPresentation.test.ts',
      ],
      ['tests/cliAuth.test.ts'],
      // Creates and fully migrates several fresh databases, and spawns the server and CLI.
      ['tests/autoMigrate.test.ts'],
      // Real bubblewrap launches (direct and Pi) need their own budget.
      ['tests/stdioSandbox.test.ts'],
      // The default group was within seconds of its 60-second limit on CI; these two are its slowest.
      ['tests/toolFilter.test.ts', 'tests/rateLimit.test.ts', 'tests/degradedConnections.test.ts'],
      ['tests/packageUpdates.test.ts', 'tests/platformUpdates.test.ts'],
      ['tests/localManagement.test.ts'],
      ['tests/sshAccess.test.ts'],
      ['tests/workspaceOutputArtifacts.test.ts'],
      ['tests/pi.test.ts'],
      ['tests/core.test.ts', 'tests/openapiOAuth.test.ts', 'tests/mcpReliability.test.ts'],
      [
        'tests/users.test.ts',
        'tests/loginProviders.test.ts',
        'tests/activity.test.ts',
        'tests/activityLegacy.test.ts',
      ],
      ['tests/shares.test.ts'],
      ['tests/teamShares.test.ts', 'tests/teamShareConcurrency.test.ts'],
      ['tests/market.test.ts', 'tests/discovery.test.ts', 'tests/rest.test.ts'],
      ['tests/sharesSurfaces.test.ts'],
      ['tests/sharesOAuth.test.ts'],
      ['tests/connectionBudget.test.ts'],
      ['tests/upstreamOAuth.test.ts'],
      [
        'tests/manifests.test.ts',
        'tests/manifestsLifecycle.test.ts',
        'tests/manifestsRegression.test.ts',
      ],
      ['tests/catalogProjection.test.ts', 'tests/projection.test.ts'],
      ['tests/catalog.test.ts', 'tests/catalogAdapters.test.ts'],
      ['tests/apps.test.ts', 'tests/interactions.test.ts', 'tests/legacyInteractions.test.ts'],
      [
        'tests/openapi.test.ts',
        'tests/openapiSchemas.test.ts',
        'tests/sessionIsolation.test.ts',
        'tests/lifecycle.test.ts',
      ],
    ];
for (const [index, args] of groups.entries()) {
  console.log(`Backend test group ${index + 1}/${groups.length}: ${args.join(' ')}`);
  const code = await runGroup(args);
  if (code !== 0) process.exitCode = 1;
}
