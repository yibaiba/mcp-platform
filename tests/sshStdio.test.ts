import { expect, test } from 'vitest';
import { connectionInput, manifestApply } from '../packages/contracts/src/index.js';
import {
  buildRemoteSshCommand,
  buildSshArgs,
  posixShellQuote,
} from '../apps/server/src/modules/mcp/sshStdioTransport.js';
import { redactConnectionText } from '../apps/server/src/modules/mcp/connectionDiagnostics.js';
import { validateDeclaration } from '../apps/server/src/modules/configuration/values.js';

const FAKE_KEY_BODY = 'AAAAC3NzaC1lZDI1NTE5AAAAIMockSyntheticKeyMaterialForUnitTestsOnly';
const FAKE_PEM_KEY = [
  ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' '),
  FAKE_KEY_BODY,
  ['-----END', 'OPENSSH', 'PRIVATE KEY-----'].join(' '),
].join('\n');

test('ssh-stdio schema validates host, username, key, and host-key pinning rules', () => {
  const valid = connectionInput.parse({
    name: 'internal-linux-mcp',
    adapter: 'direct',
    transport: 'ssh-stdio',
    mode: 'managed',
    command: '/usr/local/bin/my-mcp',
    args: ['--readonly'],
    ssh: {
      host: '10.0.0.15',
      port: 2222,
      username: 'mcp_runner',
      privateKey: FAKE_PEM_KEY,
      knownHost: '10.0.0.15 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey',
    },
  });
  expect(valid.transport).toBe('ssh-stdio');
  expect(valid.ssh?.port).toBe(2222);
  expect(valid.ssh?.trustFirstUse).toBe(false);

  // Rejects neither knownHost nor trustFirstUse
  expect(() =>
    connectionInput.parse({
      name: 'unsafe-no-pin',
      adapter: 'direct',
      transport: 'ssh-stdio',
      mode: 'managed',
      command: 'mcp-server',
      ssh: {
        host: '10.0.0.15',
        username: 'mcp_runner',
        privateKey: FAKE_PEM_KEY,
      },
    }),
  ).toThrow(/known_hosts/);

  // Accepts explicit TOFU opt-in
  const tofu = connectionInput.parse({
    name: 'tofu-opt-in',
    adapter: 'direct',
    transport: 'ssh-stdio',
    mode: 'managed',
    command: 'mcp-server',
    ssh: {
      host: '10.0.0.15',
      username: 'mcp_runner',
      privateKey: FAKE_PEM_KEY,
      trustFirstUse: true,
    },
  });
  expect(tofu.ssh?.trustFirstUse).toBe(true);

  // Blocks OpenSSH option injection via leading hyphen in host or username
  expect(() =>
    connectionInput.parse({
      name: 'bad-host',
      adapter: 'direct',
      transport: 'ssh-stdio',
      mode: 'managed',
      command: 'mcp-server',
      ssh: {
        host: '-oProxyCommand=sh',
        username: 'mcp_runner',
        privateKey: FAKE_PEM_KEY,
        trustFirstUse: true,
      },
    }),
  ).toThrow();

  expect(() =>
    connectionInput.parse({
      name: 'bad-user',
      adapter: 'direct',
      transport: 'ssh-stdio',
      mode: 'managed',
      command: 'mcp-server',
      ssh: {
        host: '10.0.0.15',
        username: '-evil',
        privateKey: FAKE_PEM_KEY,
        trustFirstUse: true,
      },
    }),
  ).toThrow();

  // Rejects non-PEM privateKey
  expect(() =>
    connectionInput.parse({
      name: 'bad-key',
      adapter: 'direct',
      transport: 'ssh-stdio',
      mode: 'managed',
      command: 'mcp-server',
      ssh: {
        host: '10.0.0.15',
        username: 'mcp_runner',
        privateKey: 'not-a-private-key',
        trustFirstUse: true,
      },
    }),
  ).toThrow(/PEM/);

  // Rejects ssh config on non-ssh-stdio transports
  expect(() =>
    connectionInput.parse({
      name: 'wrong-transport',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: 'https://example.com/mcp',
      ssh: {
        host: '10.0.0.15',
        username: 'mcp_runner',
        privateKey: FAKE_PEM_KEY,
        trustFirstUse: true,
      },
    }),
  ).toThrow(/ssh-stdio/);
});

test('buildRemoteSshCommand and buildSshArgs safely quote metacharacters and enforce BatchMode', () => {
  expect(posixShellQuote("a'b$(whoami)`id`")).toBe("'a'\\''b$(whoami)`id`'");

  const remote = buildRemoteSshCommand({
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', "/srv/data; rm -rf /'test"],
    env: { API_TOKEN: "tok'$(id)" },
    cwd: '/srv/app dir',
  });
  expect(remote).toBe(
    "cd '/srv/app dir' && exec env API_TOKEN='tok'\\''$(id)' 'npx' '-y' '@modelcontextprotocol/server-filesystem' '/srv/data; rm -rf /'\\''test'",
  );

  expect(() =>
    buildRemoteSshCommand({
      command: 'node',
      env: { 'BAD;KEY': '1' },
    }),
  ).toThrow(/环境变量名不合法/);

  const args = buildSshArgs({
    host: '10.0.0.15',
    port: 2222,
    username: 'mcp_runner',
    keyPath: '/tmp/mcp-ssh/id_key',
    knownHostsPath: '/tmp/mcp-ssh/known_hosts',
    strictHostKeyChecking: 'yes',
    connectTimeoutSec: 30,
    remoteCommand: remote,
  });
  expect(args).toContain('-T');
  expect(args).toContain('BatchMode=yes');
  expect(args).toContain('IdentitiesOnly=yes');
  expect(args).toContain('StrictHostKeyChecking=yes');
  const dashIndex = args.indexOf('--');
  expect(dashIndex).toBeGreaterThan(0);
  expect(args[dashIndex + 1]).toBe('mcp_runner@10.0.0.15');
  expect(args[dashIndex + 2]).toBe(remote);
});

test('redactConnectionText strips SSH private key blocks and lines from stderr output', () => {
  const config = connectionInput.parse({
    name: 'ssh-redact',
    adapter: 'direct',
    transport: 'ssh-stdio',
    mode: 'managed',
    command: 'mcp-server',
    ssh: {
      host: '10.0.0.15',
      username: 'mcp_runner',
      privateKey: FAKE_PEM_KEY,
      trustFirstUse: true,
    },
  });
  const redacted = redactConnectionText(
    `Load key failed: ${FAKE_PEM_KEY}\nFragment: ${FAKE_KEY_BODY}`,
    config,
  );
  expect(redacted).not.toContain(FAKE_KEY_BODY);
  expect(redacted).not.toContain('PRIVATE KEY');
  expect(redacted).toContain('[redacted]');
});

test('manifest declaration requires secretRef for ssh.privateKey and validates cleanly', () => {
  expect(() =>
    validateDeclaration(
      manifestApply.parse({
        mode: 'upsert',
        mappings: {},
        declaration: {
          version: 1,
          name: 'ssh-manifest',
          connections: {
            remote: {
              config: {
                name: 'remote',
                adapter: 'direct',
                transport: 'ssh-stdio',
                mode: 'managed',
                command: 'mcp-server',
                ssh: {
                  host: '10.0.0.15',
                  port: 22,
                  username: 'mcp_runner',
                  privateKey: { secretRef: 'ssh-key-1' },
                  knownHost: '10.0.0.15 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey',
                },
              },
            },
          },
          profiles: {},
        },
      }),
    ),
  ).not.toThrow();

  expect(() =>
    validateDeclaration(
      manifestApply.parse({
        mode: 'upsert',
        mappings: {},
        declaration: {
          version: 1,
          name: 'ssh-manifest-plaintext',
          connections: {
            remote: {
              config: {
                name: 'remote',
                adapter: 'direct',
                transport: 'ssh-stdio',
                mode: 'managed',
                command: 'mcp-server',
                ssh: {
                  host: '10.0.0.15',
                  port: 22,
                  username: 'mcp_runner',
                  privateKey: FAKE_PEM_KEY,
                  trustFirstUse: true,
                },
              },
            },
          },
          profiles: {},
        },
      }),
    ),
  ).toThrow();
});
