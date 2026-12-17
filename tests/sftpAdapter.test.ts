import { describe, expect, it } from 'vitest';
import {
  createHostVerifier,
  formatKnownHostEntry,
  hostKeyFingerprint,
  parseKnownHostKey,
} from '../apps/server/src/modules/sftp/hostVerifier.js';
import { sftpTools } from '../apps/server/src/modules/sftp/adapter.js';

function makeWireKey(keyType: string, fillByte: number): Buffer {
  const typeBuf = Buffer.from(keyType, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(typeBuf.length, 0);
  return Buffer.concat([len, typeBuf, Buffer.alloc(32, fillByte)]);
}

describe('SFTP hostVerifier TOFU & formatting', () => {
  it('formats standard port 22 and custom port known_hosts lines', () => {
    const key = makeWireKey('ssh-ed25519', 0x42);
    const std = formatKnownHostEntry('files.internal', 22, key);
    const custom = formatKnownHostEntry('files.internal', 2222, key);
    expect(std.startsWith('files.internal ssh-ed25519 ')).toBe(true);
    expect(custom.startsWith('[files.internal]:2222 ssh-ed25519 ')).toBe(true);
    expect(parseKnownHostKey(std).key.equals(key)).toBe(true);
    expect(parseKnownHostKey(custom).key.equals(key)).toBe(true);
  });

  it('pins first observed key on trustFirstUse and rejects mismatched subsequent keys', () => {
    const key1 = makeWireKey('ssh-ed25519', 0x11);
    const key2 = makeWireKey('ssh-ed25519', 0x22);
    let captured: string | undefined;

    const verifier = createHostVerifier({
      trustFirstUse: true,
      host: '192.168.9.62',
      port: 22,
      onFirstUse: (line) => {
        captured = line;
      },
    });

    expect(verifier.verify(key1)).toBe(true);
    expect(captured).toBe(formatKnownHostEntry('192.168.9.62', 22, key1));
    expect(verifier.verify(key1)).toBe(true);
    expect(verifier.verify(key2)).toBe(false);
    expect(verifier.getFailure()).toContain(hostKeyFingerprint(key1));
    expect(verifier.getFailure()).toContain(hostKeyFingerprint(key2));
  });

  it('rejects unknown host keys when neither knownHost nor trustFirstUse is enabled', () => {
    const key = makeWireKey('ssh-ed25519', 0x33);
    const verifier = createHostVerifier({ trustFirstUse: false });
    expect(verifier.verify(key)).toBe(false);
    expect(verifier.getFailure()).toContain(hostKeyFingerprint(key));
  });

  it('exposes read-only vs read-write SFTP tool surfaces accurately', () => {
    const ro = sftpTools({ rootDir: '/srv/data', readOnly: true, maxFileBytes: 1024 * 1024 });
    const rw = sftpTools({ rootDir: '/srv/data', readOnly: false, maxFileBytes: 1024 * 1024 });
    expect(ro.map((t) => t.name)).toEqual(['sftp_list', 'sftp_stat', 'sftp_read_text', 'sftp_download']);
    expect(rw.map((t) => t.name)).toContain('sftp_upload');
    expect(rw.map((t) => t.name)).toContain('sftp_delete');
  });
});
