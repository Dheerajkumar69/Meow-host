import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ensurePlatformDirectories,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import {
  buildCsrDer,
  CertificateManager,
  CertificateStorage,
  computeDns01TxtValue,
  generateEcdsaKeyPair,
  hostnameMatchesCertPattern,
  validateCertificateBundle,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'md-certmgr-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateCertForKey(
  cn: string,
  privateKeyPem: string,
  options: { sanDns?: string[]; days?: number; backdateDays?: number } = {},
): string {
  const dir = makeTempDir('md-sign-');
  const keyPath = path.join(dir, 'key.pem');
  const csrPath = path.join(dir, 'req.csr');
  const certPath = path.join(dir, 'cert.pem');
  const extPath = path.join(dir, 'ext.cnf');
  const san = options.sanDns ?? [cn];
  fs.writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
  fs.writeFileSync(
    extPath,
    `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=${cn}\n[v3_ext]\nsubjectAltName=${san.map((d) => `DNS:${d}`).join(',')}\n`,
  );
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-out', csrPath, '-config', extPath], {
    stdio: 'pipe',
  });
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      csrPath,
      '-signkey',
      keyPath,
      '-out',
      certPath,
      '-days',
      String(options.days ?? 90),
      '-extfile',
      extPath,
      '-extensions',
      'v3_ext',
    ],
    { stdio: 'pipe' },
  );
  return fs.readFileSync(certPath, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@meowdeploy/certificate-manager', () => {
  it('builds a valid RFC 2986 DER PKCS#10 CSR verified by openssl and validates X.509 bundles', () => {
    const pair = generateEcdsaKeyPair();
    const otherPair = generateEcdsaKeyPair();
    const csrDer = buildCsrDer(['*.example.com'], pair.privateKeyPem);

    const tmp = makeTempDir();
    const csrPath = path.join(tmp, 'test.csr');
    fs.writeFileSync(csrPath, csrDer);
    const verifyOut = execFileSync('openssl', ['req', '-in', csrPath, '-inform', 'DER', '-noout', '-verify'], {
      encoding: 'utf8',
    });
    assert.ok(verifyOut.includes('verify OK') || verifyOut.trim() === '');

    const certPem = generateCertForKey('*.example.com', pair.privateKeyPem, {
      sanDns: ['*.example.com', 'example.com'],
      days: 15,
    });

    const ok = validateCertificateBundle(certPem, pair.privateKeyPem, '*.example.com', {
      expiryWarningDays: 30,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.keyMatches, true);
    assert.equal(ok.hostnameMatches, true);
    assert.equal(ok.expiringSoon, true);

    const badKey = validateCertificateBundle(certPem, otherPair.privateKeyPem, '*.example.com');
    assert.equal(badKey.valid, false);
    assert.equal(badKey.keyMatches, false);

    const wrongHost = validateCertificateBundle(certPem, pair.privateKeyPem, 'other.org');
    assert.equal(wrongHost.valid, false);
    assert.equal(wrongHost.hostnameMatches, false);

    const expired = validateCertificateBundle(certPem, pair.privateKeyPem, '*.example.com', {
      now: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
    });
    assert.equal(expired.valid, false);
    assert.equal(expired.expired, true);

    // Wildcard single-label matching.
    assert.equal(hostnameMatchesCertPattern('sub.example.com', '*.example.com'), true);
    assert.equal(hostnameMatchesCertPattern('a.b.example.com', '*.example.com'), false);
    assert.equal(hostnameMatchesCertPattern('example.com', '*.example.com'), false);
  });

  it('stores certificates atomically with 0600 permissions and previous backup', () => {
    const homeDir = makeTempDir();
    ensurePlatformDirectories(homeDir);
    const storage = new CertificateStorage(homeDir);
    const p1 = storage.writeAtomic('dom_1', 'CERT-V1', 'KEY-V1');
    assert.equal(fs.statSync(p1.certPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(p1.keyPath).mode & 0o777, 0o600);

    storage.writeAtomic('dom_1', 'CERT-V2', 'KEY-V2');
    assert.equal(storage.read('dom_1')?.certPem, 'CERT-V2');
    assert.equal(
      fs.readFileSync(path.join(p1.dir, 'previous', 'fullchain.pem'), 'utf8'),
      'CERT-V1',
    );
  });

  it('executes full RFC 8555 ACME DNS-01 issuance, encrypts credentials, handles renewal failure safely, and reports honest capabilities', async () => {
    const homeDir = makeTempDir();
    const paths = ensurePlatformDirectories(homeDir);
    const keyManager = new StaticKeyManager(Buffer.from('b'.repeat(64), 'hex'));
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const expiringEvents: string[] = [];
    eventBus.on('certificate.expiring', (e) => {
      expiringEvents.push(e.hostname);
    });

    const project = dbContext.repos.projects.create({ slug: 'p1', name: 'P1' });
    const app = dbContext.repos.applications.create({
      projectId: project.id,
      slug: 'site',
      name: 'Site',
      type: 'server',
    });
    const domain = dbContext.repos.domains.create({
      applicationId: app.id,
      hostname: 'app.example.com',
      environment: 'production',
      isPrimary: true,
    });

    // In-process mock ACME v2 + Cloudflare DNS-01 API.
    const acmeHost = 'https://acme.mock.example';
    let nonceCounter = 1;
    let firstBadNonceSent = false;
    let challengeTriggered = false;
    let issuedCertPem = '';
    const cfRecords = new Map<string, { name: string; value: string }>();
    let cfDeleted = false;
    let failNextAcme = false;
    let reloadCount = 0;

    const mockDnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      // Cloudflare API mocks
      if (url.startsWith('https://api.cloudflare.com/client/v4/zones/')) {
        if (method === 'POST') {
          const payload = JSON.parse(String(init?.body)) as { name: string; content: string };
          const id = 'cf_rec_1';
          cfRecords.set(id, { name: payload.name, value: payload.content });
          return new Response(JSON.stringify({ success: true, result: { id } }), { status: 200 });
        }
        if (method === 'DELETE') {
          cfDeleted = true;
          cfRecords.clear();
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
      }

      const nextNonce = () => `nonce-${nonceCounter++}`;
      const jsonResp = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), {
          status,
          headers: {
            'Content-Type': 'application/json',
            'Replay-Nonce': nextNonce(),
            ...extraHeaders,
          },
        });

      if (url === `${acmeHost}/directory`) {
        return jsonResp({
          newNonce: `${acmeHost}/new-nonce`,
          newAccount: `${acmeHost}/new-account`,
          newOrder: `${acmeHost}/new-order`,
        });
      }
      if (url === `${acmeHost}/new-nonce`) {
        return new Response(null, { status: 200, headers: { 'Replay-Nonce': nextNonce() } });
      }
      if (failNextAcme) {
        return jsonResp({ type: 'urn:ietf:params:acme:error:serverInternal', detail: 'simulated outage' }, 500);
      }

      if (url === `${acmeHost}/new-account`) {
        return jsonResp(
          { status: 'valid' },
          201,
          { Location: `${acmeHost}/account/1` },
        );
      }
      if (url === `${acmeHost}/new-order`) {
        // Test badNonce automatic retry once.
        if (!firstBadNonceSent) {
          firstBadNonceSent = true;
          return jsonResp(
            { type: 'urn:ietf:params:acme:error:badNonce', detail: 'stale nonce' },
            400,
          );
        }
        return jsonResp(
          {
            status: 'pending',
            identifiers: [{ type: 'dns', value: 'app.example.com' }],
            authorizations: [`${acmeHost}/authz/1`],
            finalize: `${acmeHost}/order/1/finalize`,
          },
          201,
          { Location: `${acmeHost}/order/1` },
        );
      }
      if (url === `${acmeHost}/authz/1`) {
        return jsonResp({
          identifier: { type: 'dns', value: 'app.example.com' },
          status: challengeTriggered ? 'valid' : 'pending',
          challenges: [
            {
              type: 'dns-01',
              url: `${acmeHost}/chall/1`,
              status: challengeTriggered ? 'valid' : 'pending',
              token: 'tok-dns01-xyz',
            },
          ],
        });
      }
      if (url === `${acmeHost}/chall/1`) {
        assert.ok(cfRecords.has('cf_rec_1'), 'DNS-01 TXT record must exist before triggering challenge');
        challengeTriggered = true;
        return jsonResp({ status: 'pending' });
      }
      if (url === `${acmeHost}/order/1/finalize`) {
        const body = JSON.parse(String(init?.body)) as { payload: string };
        const payload = JSON.parse(Buffer.from(body.payload, 'base64url').toString('utf8')) as {
          csr: string;
        };
        const csrDer = Buffer.from(payload.csr, 'base64url');
        // Extract CSR public key and sign a real cert via openssl for realistic validation.
        const tmp = makeTempDir('md-acme-ca-');
        const caKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const caKeyPath = path.join(tmp, 'ca.key');
        const caCertPath = path.join(tmp, 'ca.crt');
        const csrPath = path.join(tmp, 'leaf.csr');
        const leafPath = path.join(tmp, 'leaf.crt');
        const extPath = path.join(tmp, 'leaf.ext');
        fs.writeFileSync(caKeyPath, caKey.privateKey.export({ type: 'pkcs8', format: 'pem' }));
        execFileSync(
          'openssl',
          ['req', '-x509', '-new', '-key', caKeyPath, '-subj', '/CN=Mock CA', '-days', '365', '-out', caCertPath],
          { stdio: 'pipe' },
        );
        fs.writeFileSync(csrPath, csrDer);
        fs.writeFileSync(extPath, 'subjectAltName=DNS:app.example.com\n');
        execFileSync(
          'openssl',
          [
            'x509',
            '-req',
            '-in',
            csrPath,
            '-inform',
            'DER',
            '-CA',
            caCertPath,
            '-CAkey',
            caKeyPath,
            '-CAcreateserial',
            '-out',
            leafPath,
            '-days',
            '20',
            '-extfile',
            extPath,
          ],
          { stdio: 'pipe' },
        );
        issuedCertPem = fs.readFileSync(leafPath, 'utf8');
        return jsonResp({
          status: 'valid',
          identifiers: [{ type: 'dns', value: 'app.example.com' }],
          authorizations: [`${acmeHost}/authz/1`],
          finalize: `${acmeHost}/order/1/finalize`,
          certificate: `${acmeHost}/cert/1`,
        });
      }
      if (url === `${acmeHost}/cert/1`) {
        return new Response(issuedCertPem, {
          status: 200,
          headers: { 'Content-Type': 'application/pem-certificate-chain', 'Replay-Nonce': nextNonce() },
        });
      }

      return new Response('not found', { status: 404 });
    };

    const certManager = new CertificateManager({
      homeDir,
      dbContext,
      keyManager,
      eventBus,
      defaultDirectoryUrl: `${acmeHost}/directory`,
      fetchImpl: mockFetch,
      dnsResolver: mockDnsResolver,
      pollIntervalMs: 10,
      maxPollAttempts: 5,
      onCertificatesChanged(bundles) {
        reloadCount = bundles.length;
      },
    });

    try {
      // Honest TLS capabilities.
      const caps = certManager.getTlsCapabilities();
      assert.equal(caps.httpsEnabled, false);
      assert.equal(caps.challenges.find((c) => c.challenge === 'http-01')?.status, 'BLOCKED_BY_ADMIN_PERMISSIONS');
      assert.equal(caps.challenges.find((c) => c.challenge === 'tls-alpn-01')?.status, 'BLOCKED_BY_ADMIN_PERMISSIONS');
      assert.equal(caps.challenges.find((c) => c.challenge === 'dns-01')?.status, 'AVAILABLE_WITH_CONFIGURATION');

      const result = await certManager.requestAcmeDns01Certificate(domain.id, {
        email: 'ops@example.com',
        dnsProvider: {
          providerType: 'cloudflare',
          apiToken: 'cf_super_secret_token_value',
          zoneId: 'zone1234567890',
        },
      });
      assert.equal(result.mode, 'issued');
      assert.equal(result.certificate.status, 'expiring'); // 20 days <= 30-day warning threshold.
      assert.equal(cfDeleted, true);
      assert.equal(reloadCount, 1);

      // Verify DNS provider token is NEVER stored plaintext in SQLite.
      const rawEnc = dbContext.repos.domains.getEncryptedDnsCredentials(domain.id);
      assert.ok(rawEnc && !rawEnc.includes('cf_super_secret_token_value'));
      assert.equal(JSON.stringify(result.certificate).includes('cf_super_secret_token_value'), false);

      // Verify httpsEnabled stays false merely because a cert file exists!
      assert.equal(certManager.getTlsCapabilities().httpsEnabled, false);

      // Verify failed renewal preserves existing valid certificate on disk & records lastError.
      failNextAcme = true;
      const summary = await certManager.checkExpiriesAndRenew({ autoRenew: true });
      assert.equal(summary.expiring.length, 1);
      assert.equal(summary.renewalFailed.length, 1);
      assert.equal(expiringEvents.length, 1);
      const afterFail = dbContext.repos.domains.findCertificateByDomainId(domain.id)!;
      assert.ok(afterFail.certPath && fs.existsSync(afterFail.certPath));
      assert.ok(afterFail.lastError && afterFail.lastError.includes('500'));

      // Quick helper check for DNS-01 digest calculation determinism.
      const sampleKey = generateEcdsaKeyPair().privateKeyPem;
      assert.equal(
        computeDns01TxtValue('abc', sampleKey),
        computeDns01TxtValue('abc', sampleKey),
      );
    } finally {
      certManager.stopScheduler();
      dbContext.close();
    }
  });
});
