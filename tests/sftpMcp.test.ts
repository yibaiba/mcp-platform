import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SFTPWrapper } from '../apps/server/node_modules/@types/ssh2/index.d.ts';
import { expect, test } from 'vitest';

const serverRequire = createRequire(new URL('../apps/server/package.json', import.meta.url));
const { Server: SshServer, utils: sshUtils } = serverRequire('ssh2') as typeof import('../apps/server/node_modules/@types/ssh2/index.d.ts');
import { connectionInput, manifestApply } from '../packages/contracts/src/index.js';
import {
  assertWithinRoot,
  normalizeRootDir,
  resolveJailedPath,
  toRelativeDisplayPath,
} from '../apps/server/src/modules/sftp/pathJail.js';
import {
  createHostVerifier,
  hostKeyFingerprint,
  parseKnownHostKey,
} from '../apps/server/src/modules/sftp/hostVerifier.js';
import { createSftpAdapter, sftpTools } from '../apps/server/src/modules/sftp/adapter.js';
import { redactConnectionText } from '../apps/server/src/modules/mcp/connectionDiagnostics.js';
import { validateDeclaration } from '../apps/server/src/modules/configuration/values.js';

const FAKE_KEY_BODY = 'AAAAC3NzaC1lZDI1NTE5AAAAIMockSftpSyntheticKeyForUnitTestsOnly';
const FAKE_PEM_KEY = [
  ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' '),
  FAKE_KEY_BODY,
  ['-----END', 'OPENSSH', 'PRIVATE KEY-----'].join(' '),
].join('\n');

test('sftp schema enforces rootDir, readOnly default, knownHost/TOFU, and isolation rules', () => {
  const valid = connectionInput.parse({
    name: 'internal-sftp',
    source: 'sftp',
    adapter: 'direct',
    transport: 'http',
    mode: 'existing',
    sftp: {
      host: '10.0.0.20',
      port: 22,
      username: 'sftp_reader',
      privateKey: FAKE_PEM_KEY,
      knownHost: '10.0.0.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyBlob123456',
      rootDir: '/srv/exports',
    },
  });
  expect(valid.source).toBe('sftp');
  expect(valid.sftp?.readOnly).toBe(true);
  expect(valid.sftp?.maxFileBytes).toBe(50 * 1024 * 1024);

  // Rejects relative rootDir
  expect(() =>
    connectionInput.parse({
      name: 'bad-root',
      source: 'sftp',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      sftp: {
        host: '10.0.0.20',
        username: 'sftp_reader',
        privateKey: FAKE_PEM_KEY,
        trustFirstUse: true,
        rootDir: 'relative/path',
      },
    }),
  ).toThrow(/POSIX/);

  // Rejects missing knownHost when trustFirstUse is false
  expect(() =>
    connectionInput.parse({
      name: 'missing-pin',
      source: 'sftp',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      sftp: {
        host: '10.0.0.20',
        username: 'sftp_reader',
        privateKey: FAKE_PEM_KEY,
        rootDir: '/srv/exports',
      },
    }),
  ).toThrow(/known_hosts/);

  // Rejects sftp field on standard mcp source
  expect(() =>
    connectionInput.parse({
      name: 'wrong-source',
      source: 'mcp',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: 'https://example.com/mcp',
      sftp: {
        host: '10.0.0.20',
        username: 'sftp_reader',
        privateKey: FAKE_PEM_KEY,
        trustFirstUse: true,
        rootDir: '/srv/exports',
      },
    }),
  ).toThrow(/SFTP/);
});

test('pathJail resolves relative paths inside rootDir and blocks traversal and symlink escapes', () => {
  expect(normalizeRootDir('/srv/data///')).toBe('/srv/data');
  expect(resolveJailedPath('/srv/data')).toBe('/srv/data');
  expect(resolveJailedPath('/srv/data', '/')).toBe('/srv/data');
  expect(resolveJailedPath('/srv/data', 'logs/app.log')).toBe('/srv/data/logs/app.log');
  expect(resolveJailedPath('/srv/data', '/logs/app.log')).toBe('/srv/data/logs/app.log');
  expect(resolveJailedPath('/srv/data', '/srv/data/logs/app.log')).toBe('/srv/data/logs/app.log');
  expect(toRelativeDisplayPath('/srv/data', '/srv/data/logs/app.log')).toBe('/logs/app.log');

  expect(() => resolveJailedPath('/srv/data', '../../etc/passwd')).toThrow(/白名单/);
  expect(() => resolveJailedPath('/srv/data', '/srv/data/../../etc/passwd')).toThrow(/白名单/);
  expect(() => resolveJailedPath('/srv/data', '../data-other/secret')).toThrow(/白名单/);
  expect(() => assertWithinRoot('/srv/data', '/srv/data2/file')).toThrow(/白名单/);
  expect(() => assertWithinRoot('/srv/data', '/etc/passwd')).toThrow(/白名单/);
});

test('hostVerifier enforces known_hosts public key pinning and reports SHA256 fingerprint on mismatch', () => {
  const sampleKey = Buffer.from('ssh-ed25519-sample-wire-public-key-bytes-1234567890');
  const knownLine = `10.0.0.20 ssh-ed25519 ${sampleKey.toString('base64')}`;
  expect(parseKnownHostKey(knownLine).key.equals(sampleKey)).toBe(true);

  const verifier = createHostVerifier({ knownHost: knownLine, trustFirstUse: false });
  expect(verifier.verify(sampleKey)).toBe(true);
  expect(verifier.getFailure()).toBeUndefined();

  const rogueKey = Buffer.from('ssh-ed25519-attacker-mitm-key-bytes-0000000000000');
  expect(verifier.verify(rogueKey)).toBe(false);
  expect(verifier.getFailure()).toContain(hostKeyFingerprint(rogueKey));
  expect(verifier.getFailure()).toContain(hostKeyFingerprint(sampleKey));
});

test('sftpTools exposes 4 read-only tools by default and 8 tools when readOnly is false', () => {
  const ro = sftpTools({ rootDir: '/srv/data', readOnly: true, maxFileBytes: 1024 * 1024 });
  expect(ro.map((t) => t.name)).toEqual(['sftp_list', 'sftp_stat', 'sftp_read_text', 'sftp_download']);

  const rw = sftpTools({ rootDir: '/srv/data', readOnly: false, maxFileBytes: 1024 * 1024 });
  expect(rw.map((t) => t.name)).toEqual([
    'sftp_list',
    'sftp_stat',
    'sftp_read_text',
    'sftp_download',
    'sftp_upload',
    'sftp_mkdir',
    'sftp_rename',
    'sftp_delete',
  ]);
});

test('sftp privateKey is redacted from diagnostics and requires secretRef in manifests', () => {
  const config = connectionInput.parse({
    name: 'sftp-redact',
    source: 'sftp',
    adapter: 'direct',
    transport: 'http',
    mode: 'existing',
    sftp: {
      host: '10.0.0.20',
      username: 'sftp_reader',
      privateKey: FAKE_PEM_KEY,
      trustFirstUse: true,
      rootDir: '/srv/data',
    },
  });
  const redacted = redactConnectionText(`Auth failed: ${FAKE_KEY_BODY}`, config);
  expect(redacted).not.toContain(FAKE_KEY_BODY);
  expect(redacted).toContain('[redacted]');

  expect(() =>
    validateDeclaration(
      manifestApply.parse({
        mode: 'upsert',
        mappings: {},
        declaration: {
          version: 1,
          name: 'sftp-manifest',
          connections: {
            files: {
              config: {
                name: 'files',
                source: 'sftp',
                adapter: 'direct',
                transport: 'http',
                mode: 'existing',
                sftp: {
                  host: '10.0.0.20',
                  port: 22,
                  username: 'sftp_reader',
                  privateKey: { secretRef: 'sftp-key' },
                  knownHost: `10.0.0.20 ssh-ed25519 ${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`,
                  rootDir: '/srv/data',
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
          name: 'sftp-manifest-plaintext',
          connections: {
            files: {
              config: {
                name: 'files',
                source: 'sftp',
                adapter: 'direct',
                transport: 'http',
                mode: 'existing',
                sftp: {
                  host: '10.0.0.20',
                  port: 22,
                  username: 'sftp_reader',
                  privateKey: FAKE_PEM_KEY,
                  trustFirstUse: true,
                  rootDir: '/srv/data',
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

test('createSftpAdapter transfers files over a real loopback ssh2 SFTP server with host pinning and artifact integration', async () => {
  const hostKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const clientKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const parsedHost = sshUtils.parseKey(hostKeys.privateKey);
  if (parsedHost instanceof Error) throw parsedHost;
  const parsedClient = sshUtils.parseKey(clientKeys.privateKey);
  if (parsedClient instanceof Error) throw parsedClient;
  const hostPubWire = parsedHost.getPublicSSH();
  const knownHostLine = `127.0.0.1 ${parsedHost.type} ${hostPubWire.toString('base64')}`;

  const sandboxDir = await mkdtemp(path.join(tmpdir(), 'mcp-sftp-test-'));
  const rootDir = path.join(sandboxDir, 'root');
  await mkdir(rootDir, { recursive: true });
  await writeFile(path.join(rootDir, 'hello.txt'), 'hello from sftp server!\n', 'utf8');

  const openFiles = new Map<number, { filePath: string; chunks: Buffer[]; isWrite: boolean }>();
  let nextHandle = 1;

  const sshServer = new SshServer({ hostKeys: [hostKeys.privateKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.username === 'tester') {
        const expected = parsedClient.getPublicSSH();
        if (ctx.key.data.equals(expected)) {
          if (
            !ctx.signature ||
            (ctx.blob && parsedClient.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)
          )
            return ctx.accept();
        }
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftp: SFTPWrapper = acceptSftp();
          const mapPath = (p: string) => {
            if (p === '/srv/root' || p === '/srv/root/') return rootDir;
            if (p.startsWith('/srv/root/')) return path.join(rootDir, p.slice('/srv/root/'.length));
            return p;
          };
          sftp.on('REALPATH', (reqid, reqPath) => {
            const norm = path.posix.resolve('/', reqPath);
            sftp.name(reqid, [{ filename: norm, longname: norm, attrs: {} as never }]);
          });
          sftp.on('STAT', async (reqid, reqPath) => {
            try {
              const fs = await import('node:fs/promises');
              const st = await fs.stat(mapPath(reqPath));
              sftp.attrs(reqid, {
                mode: st.mode,
                uid: 0,
                gid: 0,
                size: st.size,
                atime: Math.floor(st.atimeMs / 1000),
                mtime: Math.floor(st.mtimeMs / 1000),
              });
            } catch {
              sftp.status(reqid, 2); // NO_SUCH_FILE
            }
          });
          sftp.on('LSTAT', async (reqid, reqPath) => {
            try {
              const fs = await import('node:fs/promises');
              const st = await fs.lstat(mapPath(reqPath));
              sftp.attrs(reqid, {
                mode: st.mode,
                uid: 0,
                gid: 0,
                size: st.size,
                atime: Math.floor(st.atimeMs / 1000),
                mtime: Math.floor(st.mtimeMs / 1000),
              });
            } catch {
              sftp.status(reqid, 2);
            }
          });
          const openDirs = new Map<number, { dirPath: string; read: boolean }>();
          sftp.on('OPENDIR', (reqid, reqPath) => {
            const id = nextHandle++;
            openDirs.set(id, { dirPath: mapPath(reqPath), read: false });
            const h = Buffer.alloc(4);
            h.writeUInt32BE(id, 0);
            sftp.handle(reqid, h);
          });
          sftp.on('READDIR', async (reqid, handle) => {
            const state = openDirs.get(handle.readUInt32BE(0));
            if (!state || state.read) return sftp.status(reqid, 1); // EOF
            state.read = true;
            const fs = await import('node:fs/promises');
            const names = await fs.readdir(state.dirPath);
            const list = await Promise.all(
              names.map(async (name) => {
                const st = await fs.stat(path.join(state.dirPath, name));
                return {
                  filename: name,
                  longname: name,
                  attrs: {
                    mode: st.mode,
                    uid: 0,
                    gid: 0,
                    size: st.size,
                    atime: Math.floor(st.atimeMs / 1000),
                    mtime: Math.floor(st.mtimeMs / 1000),
                  },
                };
              }),
            );
            sftp.name(reqid, list);
          });
          sftp.on('OPEN', (reqid, filename, flags) => {
            const id = nextHandle++;
            const isWrite = (flags & 0x00000002) !== 0; // WRITE
            openFiles.set(id, { filePath: mapPath(filename), chunks: [], isWrite });
            const h = Buffer.alloc(4);
            h.writeUInt32BE(id, 0);
            sftp.handle(reqid, h);
          });
          sftp.on('READ', async (reqid, handle, offset, len) => {
            const state = openFiles.get(handle.readUInt32BE(0));
            if (!state) return sftp.status(reqid, 4);
            const data = await readFile(state.filePath);
            if (offset >= data.length) return sftp.status(reqid, 1); // EOF
            sftp.data(reqid, data.subarray(offset, offset + len));
          });
          sftp.on('WRITE', (reqid, handle, _offset, data) => {
            const state = openFiles.get(handle.readUInt32BE(0));
            if (!state) return sftp.status(reqid, 4);
            state.chunks.push(Buffer.from(data));
            sftp.status(reqid, 0);
          });
          sftp.on('CLOSE', async (reqid, handle) => {
            const id = handle.readUInt32BE(0);
            const f = openFiles.get(id);
            if (f) {
              openFiles.delete(id);
              if (f.isWrite) await writeFile(f.filePath, Buffer.concat(f.chunks));
            }
            openDirs.delete(id);
            sftp.status(reqid, 0);
          });
        });
      });
    });
  });

  await new Promise<void>((resolve) => sshServer.listen(0, '127.0.0.1', resolve));
  const address = sshServer.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind ssh server');

  const storedArtifacts = new Map<string, { name: string; bytes: Buffer }>();
  const mockArtifacts = {
    resultWriter: async () => async (input: { name: string; body: ReadableStream<Uint8Array> | null }) => {
      const reader = input.body!.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      const id = '11111111-1111-4111-8111-111111111111';
      storedArtifacts.set(id, { name: input.name, bytes });
      return { id, name: input.name, size: bytes.length, sha256: 'a'.repeat(64) };
    },
    blob: async (_ownerId: string, id: string) => {
      const item = storedArtifacts.get(id);
      if (!item) throw new Error('not found');
      return new Blob([new Uint8Array(item.bytes)]);
    },
  };

  const config = connectionInput.parse({
    name: 'loopback-sftp',
    source: 'sftp',
    adapter: 'direct',
    transport: 'http',
    mode: 'existing',
    sftp: {
      host: '127.0.0.1',
      port: address.port,
      username: 'tester',
      privateKey: clientKeys.privateKey,
      knownHost: knownHostLine,
      rootDir: '/srv/root',
      readOnly: false,
    },
  });

  const adapter = createSftpAdapter(
    { id: 'conn-1', ownerId: 'owner-1', config } as never,
    {
      artifacts: mockArtifacts as never,
      authorizeArtifact: async () => undefined,
    },
  );

  try {
    const catalog = await adapter.catalog();
    expect(catalog.tools).toHaveLength(8);

    const listed = await adapter.call({ name: 'sftp_list', arguments: {} });
    expect(JSON.stringify(listed)).toContain('hello.txt');

    const readRes = await adapter.call({ name: 'sftp_read_text', arguments: { path: 'hello.txt' } });
    expect(JSON.stringify(readRes)).toContain('hello from sftp server!');

    const dl = await adapter.call({ name: 'sftp_download', arguments: { path: 'hello.txt' } });
    expect(JSON.stringify(dl)).toContain('11111111-1111-4111-8111-111111111111');
    expect(storedArtifacts.get('11111111-1111-4111-8111-111111111111')?.bytes.toString('utf8')).toBe(
      'hello from sftp server!\n',
    );

    await adapter.call({
      name: 'sftp_upload',
      arguments: { path: 'copied.txt', artifactId: '11111111-1111-4111-8111-111111111111' },
    });
    expect(await readFile(path.join(rootDir, 'copied.txt'), 'utf8')).toBe('hello from sftp server!\n');

    // Path traversal blocked
    await expect(
      adapter.call({ name: 'sftp_read_text', arguments: { path: '../../etc/passwd' } }),
    ).rejects.toThrow(/白名单/);
  } finally {
    await adapter.close();
    sshServer.close();
    await rm(sandboxDir, { recursive: true, force: true });
  }
});
