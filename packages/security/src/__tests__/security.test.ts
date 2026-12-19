import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { EncryptionKeyError, isSafeIdentifier, SsrfBlockedError, ValidationError } from '@meowdeploy/shared';
import {
  base32Encode,
  buildOtpauthUri,
  decryptSecret,
  encryptSecret,
  EnvKeyManager,
  FileKeyManager,
  generateId,
  generateOpaqueToken,
  generateRecoveryCodes,
  generateTotpCode,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  hashToken,
  isBlockedIpAddress,
  isEncryptedEnvelope,
  needsPasswordRehash,
  reencryptSecret,
  safeFetch,
  signHmacSha256,
  StaticKeyManager,
  validateOutboundUrl,
  verifyHmacSha256,
  verifyPassword,
  verifyTotpCode,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@meowdeploy/security key management', () => {
  it('creates private 0600 keyring, reloads it, and rotates cleanly', () => {
    const dir = makeTempDir('md-keys-');
    const keyringPath = path.join(dir, 'encryption', 'keyring.json');

    assert.throws(() => FileKeyManager.load({ filePath: keyringPath, allowCreate: false }), EncryptionKeyError);

    const km1 = FileKeyManager.load({ filePath: keyringPath, allowCreate: true });
    assert.equal(fs.statSync(keyringPath).mode & 0o777, 0o600);
    const firstKeyId = km1.getActiveKey().id;

    const km2 = FileKeyManager.load({ filePath: keyringPath, allowCreate: false });
    assert.equal(km2.getActiveKey().id, firstKeyId);

    const rotated = km2.rotateKey();
    assert.notEqual(rotated.id, firstKeyId);
    assert.equal(km2.getKeyById(firstKeyId)?.status, 'retired');
    assert.equal(km2.getActiveKey().id, rotated.id);
    assert.equal(fs.statSync(keyringPath).mode & 0o777, 0o600);
  });

  it('fails closed on corrupted keyring and overly permissive file mode', () => {
    const dir = makeTempDir('md-keys-bad-');
    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not json', { mode: 0o600 });
    assert.throws(() => FileKeyManager.load({ filePath: corruptPath }), EncryptionKeyError);

    const loosePath = path.join(dir, 'loose.json');
    FileKeyManager.load({ filePath: loosePath, allowCreate: true });
    fs.chmodSync(loosePath, 0o644);
    assert.throws(() => FileKeyManager.load({ filePath: loosePath }), EncryptionKeyError);
  });

  it('supports EnvKeyManager with active and legacy keys', () => {
    const active = crypto.randomBytes(32).toString('base64');
    const legacy = crypto.randomBytes(32).toString('base64');
    const km = new EnvKeyManager({
      MEOWDEPLOY_MASTER_KEY: active,
      MEOWDEPLOY_MASTER_KEY_ID: 'env-v2',
      MEOWDEPLOY_LEGACY_KEYS: `env-v1:${legacy}`,
    });

    assert.equal(km.getActiveKey().id, 'env-v2');
    assert.equal(km.getKeyById('env-v1')?.status, 'retired');
    assert.throws(() => new EnvKeyManager({ MEOWDEPLOY_MASTER_KEY: 'too-short' }), EncryptionKeyError);
  });
});

describe('@meowdeploy/security encryption', () => {
  it('roundtrips AES-256-GCM secrets with random IVs and detects tampering/AAD swap', () => {
    const km = new StaticKeyManager();
    const aadA = 'env:app-1:production:runtime:API_KEY';
    const aadB = 'env:app-2:production:runtime:API_KEY';

    const ct1 = encryptSecret('top-secret-value', km, aadA);
    const ct2 = encryptSecret('top-secret-value', km, aadA);
    assert.equal(isEncryptedEnvelope(ct1), true);
    assert.notEqual(ct1, ct2); // Unique IV every time

    assert.equal(decryptSecret(ct1, km, aadA), 'top-secret-value');
    // Cross-row AAD swap must fail
    assert.throws(() => decryptSecret(ct1, km, aadB), EncryptionKeyError);

    // Bit-flip ciphertext must fail
    const parts = ct1.split(':');
    const flippedBuf = Buffer.from(parts[4]!, 'base64url');
    flippedBuf[0] = flippedBuf[0]! ^ 0xff;
    parts[4] = flippedBuf.toString('base64url');
    assert.throws(() => decryptSecret(parts.join(':'), km, aadA), EncryptionKeyError);
  });

  it('re-encrypts retired envelopes under a rotated active key', () => {
    const km = new StaticKeyManager();
    const aad = 'env:app-1:production:runtime:DB_URL';
    const original = encryptSecret('postgres://secret', km, aad);

    const same = reencryptSecret(original, km, aad);
    assert.equal(same.rotated, false);

    km.rotateKey();
    const next = reencryptSecret(original, km, aad);
    assert.equal(next.rotated, true);
    assert.equal(decryptSecret(next.envelope, km, aad), 'postgres://secret');
  });
});

describe('@meowdeploy/security passwords & tokens', () => {
  it('hashes and verifies passwords via scrypt and rejects invalid inputs safely', async () => {
    const hash = await hashPassword('Correct-Horse-Battery-99!');
    assert.equal(hash.startsWith('$scrypt$'), true);
    assert.equal(await verifyPassword('Correct-Horse-Battery-99!', hash), true);
    assert.equal(await verifyPassword('Wrong-Password-1234!', hash), false);
    assert.equal(await verifyPassword('Correct-Horse-Battery-99!', 'malformed-hash'), false);
    assert.equal(await verifyPassword('a'.repeat(2000), hash), false);
    assert.equal(needsPasswordRehash(hash), false);
    assert.equal(needsPasswordRehash('$scrypt$n=1024,r=8,p=1$YWJjZGVmZ2gxMjM0$YWJjZGVmZ2gxMjM0NTY3ODkw'), true);

    await assert.rejects(() => hashPassword('short'), ValidationError);
    await assert.rejects(() => hashPassword('x'.repeat(1100)), ValidationError);
  });

  it('generates safe IDs, hashes tokens, and verifies HMAC-SHA256 signatures', () => {
    const id = generateId('app');
    assert.equal(isSafeIdentifier(id), true);

    const token = generateOpaqueToken(32);
    assert.equal(hashToken(token).length, 64);

    const payload = JSON.stringify({ ref: 'refs/heads/main' });
    const sig = signHmacSha256('webhook-secret', payload);
    assert.equal(verifyHmacSha256('webhook-secret', payload, sig), true);
    assert.equal(verifyHmacSha256('webhook-secret', payload, `sha256=${sig}`), true);
    assert.equal(verifyHmacSha256('webhook-secret', payload, sig.replace(/^./, sig[0] === 'a' ? 'b' : 'a')), false);
    assert.equal(verifyHmacSha256('webhook-secret', payload, 'not-hex'), false);
  });
});

describe('@meowdeploy/security totp', () => {
  it('matches RFC 6238 SHA-1 test vector and enforces replay protection', () => {
    const secretBase32 = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    // RFC 6238 Appendix B: T=59s with 8 digits -> 94287082 (6 digits -> 287082)
    const code8 = generateTotpCode(secretBase32, { timestampMs: 59_000, digits: 8 });
    assert.equal(code8, '94287082');

    const code6 = generateTotpCode(secretBase32, { timestampMs: 59_000, digits: 6 });
    assert.equal(code6, '287082');

    const ok = verifyTotpCode(secretBase32, code6, { timestampMs: 59_000 });
    assert.equal(ok.valid, true);
    assert.equal(ok.matchedStep, 1);

    // Replay of same step must be rejected
    const replay = verifyTotpCode(secretBase32, code6, {
      timestampMs: 59_000,
      lastUsedStep: ok.matchedStep,
    });
    assert.equal(replay.valid, false);

    const freshSecret = generateTotpSecret();
    const uri = buildOtpauthUri({
      issuer: 'MeowDeploy',
      accountName: 'owner@example.com',
      secret: freshSecret,
    });
    assert.equal(uri.startsWith('otpauth://totp/MeowDeploy:owner%40example.com?'), true);

    const codes = generateRecoveryCodes(5);
    assert.equal(codes.length, 5);
    assert.equal(hashRecoveryCode(codes[0]!), hashRecoveryCode(codes[0]!.toLowerCase().replace('-', '')));
  });
});

describe('@meowdeploy/security ssrf', () => {
  it('blocks private, loopback, metadata, reserved, and IPv4-mapped IPv6 addresses', () => {
    const blocked = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.10.2',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::',
      '2001:db8::1',
      'not-an-ip',
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIpAddress(ip), true, `Expected ${ip} to be blocked`);
    }

    assert.equal(isBlockedIpAddress('93.184.216.34'), false);
    assert.equal(isBlockedIpAddress('1.1.1.1'), false);
    assert.equal(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946'), false);
  });

  it('rejects blocked protocols, credentials, metadata hostnames, and mixed DNS records', async () => {
    await assert.rejects(() => validateOutboundUrl('file:///etc/passwd'), SsrfBlockedError);
    await assert.rejects(() => validateOutboundUrl('https://user:pass@example.com'), SsrfBlockedError);
    await assert.rejects(() => validateOutboundUrl('http://metadata.google.internal/computeMetadata/v1/'), SsrfBlockedError);

    await assert.rejects(
      () =>
        validateOutboundUrl('https://rebind.example.com', {
          dnsResolver: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ],
        }),
      SsrfBlockedError,
    );

    const ok = await validateOutboundUrl('https://public.example.com/hook', {
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(ok.url.hostname, 'public.example.com');
  });

  it('re-validates redirect hops and enforces streaming response size limit', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

    await assert.rejects(
      () =>
        safeFetch('https://public.example.com/start', {
          dnsResolver: publicDns,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://169.254.169.254/latest/meta-data/' },
            }),
        }),
      SsrfBlockedError,
    );

    await assert.rejects(
      () =>
        safeFetch('https://public.example.com/huge', {
          dnsResolver: publicDns,
          maxResponseBytes: 64,
          fetchImpl: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(100));
                  controller.close();
                },
              }),
              { status: 200 },
            ),
        }),
      SsrfBlockedError,
    );

    const res = await safeFetch('https://public.example.com/ok', {
      dnsResolver: publicDns,
      maxResponseBytes: 1024,
      fetchImpl: async () => new Response('hello safe world', { status: 200 }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8'), 'hello safe world');

    // Cross-origin redirect strips sensitive auth/cookie headers
    const seenHeaders: Array<Record<string, string>> = [];
    const redirected = await safeFetch('https://origin-a.example.com/start', {
      dnsResolver: publicDns,
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=secret',
        'X-Custom': 'keep-me',
      },
      fetchImpl: async (url, init) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        if (String(url).includes('origin-a.example.com')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://origin-b.example.com/final' },
          });
        }
        return new Response('done', { status: 200 });
      },
    });
    assert.equal(redirected.status, 200);
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer secret-token');
    assert.equal(seenHeaders[1]?.Authorization, undefined);
    assert.equal(seenHeaders[1]?.Cookie, undefined);
    assert.equal(seenHeaders[1]?.['X-Custom'], 'keep-me');
  });
});
