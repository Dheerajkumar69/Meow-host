import crypto from 'node:crypto';
import { safeFetch, type DnsResolverFn } from '@meowdeploy/security';
import { CertificateError } from '@meowdeploy/shared';

export const LETS_ENCRYPT_PRODUCTION_DIRECTORY =
  'https://acme-v02.api.letsencrypt.org/directory';
export const LETS_ENCRYPT_STAGING_DIRECTORY =
  'https://acme-staging-v02.api.letsencrypt.org/directory';

export interface AcmeDirectory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  revokeCert?: string;
}

export interface AcmeOrderResponse {
  status: 'pending' | 'ready' | 'processing' | 'valid' | 'invalid';
  expires?: string;
  identifiers: Array<{ type: string; value: string }>;
  authorizations: string[];
  finalize: string;
  certificate?: string;
  error?: { type?: string; detail?: string };
}

export interface AcmeAuthorizationResponse {
  identifier: { type: string; value: string };
  status: 'pending' | 'valid' | 'invalid' | 'deactivated' | 'expired' | 'revoked';
  challenges: Array<{
    type: string;
    url: string;
    status: 'pending' | 'processing' | 'valid' | 'invalid';
    token: string;
    error?: { type?: string; detail?: string };
  }>;
}

export interface AcmeClientOptions {
  directoryUrl: string;
  accountPrivateKeyPem: string;
  accountUrl?: string | null;
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function extractEcPublicJwk(privateKey: crypto.KeyObject): {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
} {
  const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new CertificateError('ACME account key must be an ECDSA P-256 key.');
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: jwk.x,
    y: jwk.y,
  };
}

export function computeJwkThumbprint(privateKeyPem: string): string {
  const jwk = extractEcPublicJwk(crypto.createPrivateKey(privateKeyPem));
  // RFC 7638 canonical lexicographical member order: crv, kty, x, y
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

export function computeDns01TxtValue(token: string, accountPrivateKeyPem: string): string {
  const thumbprint = computeJwkThumbprint(accountPrivateKeyPem);
  const keyAuthorization = `${token}.${thumbprint}`;
  return crypto.createHash('sha256').update(keyAuthorization, 'utf8').digest('base64url');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AcmeClient {
  private readonly directoryUrl: string;
  private readonly accountKey: crypto.KeyObject;
  private readonly accountJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly dnsResolver: DnsResolverFn | undefined;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;

  private directory: AcmeDirectory | null = null;
  private accountUrl: string | null;
  private replayNonce: string | null = null;

  constructor(options: AcmeClientOptions) {
    this.directoryUrl = options.directoryUrl;
    this.accountKey = crypto.createPrivateKey(options.accountPrivateKeyPem);
    this.accountJwk = extractEcPublicJwk(this.accountKey);
    this.accountUrl = options.accountUrl ?? null;
    this.fetchImpl = options.fetchImpl;
    this.dnsResolver = options.dnsResolver;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 30;
  }

  public getAccountUrl(): string | null {
    return this.accountUrl;
  }

  private async httpRequest(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
  ) {
    const res = await safeFetch(url, {
      method: init.method,
      allowedProtocols: ['https:'],
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 20_000,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(this.dnsResolver ? { dnsResolver: this.dnsResolver } : {}),
    });
    const nextNonce = res.headers.get('replay-nonce');
    if (nextNonce) {
      this.replayNonce = nextNonce;
    }
    return res;
  }

  public async getDirectory(): Promise<AcmeDirectory> {
    if (this.directory) return this.directory;
    const res = await this.httpRequest(this.directoryUrl, { method: 'GET' });
    if (res.status < 200 || res.status >= 300) {
      throw new CertificateError(`Failed to fetch ACME directory (HTTP ${res.status}).`, {
        statusCode: 502,
      });
    }
    const parsed = JSON.parse(res.body.toString('utf8')) as Partial<AcmeDirectory>;
    if (!parsed.newNonce || !parsed.newAccount || !parsed.newOrder) {
      throw new CertificateError('ACME directory response is missing required endpoints.', {
        statusCode: 502,
      });
    }
    this.directory = {
      newNonce: parsed.newNonce,
      newAccount: parsed.newAccount,
      newOrder: parsed.newOrder,
      ...(parsed.revokeCert ? { revokeCert: parsed.revokeCert } : {}),
    };
    return this.directory;
  }

  private async getNonce(): Promise<string> {
    if (this.replayNonce) {
      const nonce = this.replayNonce;
      this.replayNonce = null;
      return nonce;
    }
    const dir = await this.getDirectory();
    const res = await this.httpRequest(dir.newNonce, { method: 'HEAD' });
    const nonce = res.headers.get('replay-nonce');
    if (!nonce) {
      throw new CertificateError('ACME server did not return a Replay-Nonce header.', {
        statusCode: 502,
      });
    }
    return nonce;
  }

  private signJws(url: string, nonce: string, payload: unknown, useJwk: boolean): string {
    const protectedObj: Record<string, unknown> = {
      alg: 'ES256',
      nonce,
      url,
    };
    if (useJwk) {
      protectedObj.jwk = this.accountJwk;
    } else if (this.accountUrl) {
      protectedObj.kid = this.accountUrl;
    } else {
      throw new CertificateError('ACME account URL (kid) is not registered yet.');
    }

    const protectedB64 = toBase64Url(JSON.stringify(protectedObj));
    const payloadB64 = payload === null ? '' : toBase64Url(JSON.stringify(payload));
    const signingInput = `${protectedB64}.${payloadB64}`;

    // RFC 7515 ES256 requires raw IEEE P1363 (r || s) 64-byte signature.
    const sig = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
      key: this.accountKey,
      dsaEncoding: 'ieee-p1363',
    });

    return JSON.stringify({
      protected: protectedB64,
      payload: payloadB64,
      signature: toBase64Url(sig),
    });
  }

  private async signedPost(url: string, payload: unknown, useJwk = false) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nonce = await this.getNonce();
      const body = this.signJws(url, nonce, payload, useJwk);
      const res = await this.httpRequest(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/jose+json' },
        body,
      });

      if (res.status === 400 && attempt === 0) {
        const text = res.body.toString('utf8');
        if (text.includes('urn:ietf:params:acme:error:badNonce')) {
          continue;
        }
      }
      return res;
    }
    throw new CertificateError('ACME request failed after badNonce retry.', { statusCode: 502 });
  }

  public async ensureAccount(email: string): Promise<string> {
    if (this.accountUrl) return this.accountUrl;
    const dir = await this.getDirectory();
    const res = await this.signedPost(
      dir.newAccount,
      {
        termsOfServiceAgreed: true,
        contact: [`mailto:${email.trim()}`],
      },
      true,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new CertificateError(
        `ACME account registration failed (HTTP ${res.status}): ${res.body.toString('utf8').slice(0, 300)}`,
        { statusCode: 502 },
      );
    }
    const location = res.headers.get('location');
    if (!location) {
      throw new CertificateError('ACME newAccount response is missing Location header.', {
        statusCode: 502,
      });
    }
    this.accountUrl = location;
    return location;
  }

  public async createOrder(hostname: string): Promise<{ orderUrl: string; order: AcmeOrderResponse }> {
    const dir = await this.getDirectory();
    const res = await this.signedPost(dir.newOrder, {
      identifiers: [{ type: 'dns', value: hostname.trim().toLowerCase() }],
    });
    if (res.status < 200 || res.status >= 300) {
      throw new CertificateError(
        `ACME newOrder failed (HTTP ${res.status}): ${res.body.toString('utf8').slice(0, 300)}`,
        { statusCode: 502 },
      );
    }
    const orderUrl = res.headers.get('location') ?? '';
    const order = JSON.parse(res.body.toString('utf8')) as AcmeOrderResponse;
    return { orderUrl, order };
  }

  public async fetchAuthorization(authzUrl: string): Promise<AcmeAuthorizationResponse> {
    const res = await this.signedPost(authzUrl, null);
    if (res.status < 200 || res.status >= 300) {
      throw new CertificateError(`Failed to fetch ACME authorization (HTTP ${res.status}).`, {
        statusCode: 502,
      });
    }
    return JSON.parse(res.body.toString('utf8')) as AcmeAuthorizationResponse;
  }

  public async triggerChallenge(challengeUrl: string): Promise<void> {
    const res = await this.signedPost(challengeUrl, {});
    if (res.status < 200 || res.status >= 300) {
      throw new CertificateError(
        `Failed to trigger ACME DNS-01 challenge (HTTP ${res.status}): ${res.body.toString('utf8').slice(0, 300)}`,
        { statusCode: 502 },
      );
    }
  }

  public async pollAuthorizationValid(authzUrl: string): Promise<AcmeAuthorizationResponse> {
    for (let i = 0; i < this.maxPollAttempts; i += 1) {
      const authz = await this.fetchAuthorization(authzUrl);
      if (authz.status === 'valid') return authz;
      if (authz.status === 'invalid' || authz.status === 'revoked' || authz.status === 'expired') {
        const errDetail = authz.challenges.find((c) => c.error)?.error?.detail ?? authz.status;
        throw new CertificateError(`ACME DNS-01 authorization failed: ${errDetail}`, {
          statusCode: 502,
        });
      }
      await sleep(this.pollIntervalMs);
    }
    throw new CertificateError('Timed out waiting for ACME DNS-01 authorization.', {
      statusCode: 504,
    });
  }

  public async finalizeAndDownloadCert(
    orderUrl: string,
    finalizeUrl: string,
    csrDer: Buffer,
  ): Promise<string> {
    const finRes = await this.signedPost(finalizeUrl, {
      csr: toBase64Url(csrDer),
    });
    if (finRes.status < 200 || finRes.status >= 300) {
      throw new CertificateError(
        `ACME order finalization failed (HTTP ${finRes.status}): ${finRes.body.toString('utf8').slice(0, 300)}`,
        { statusCode: 502 },
      );
    }

    let order = JSON.parse(finRes.body.toString('utf8')) as AcmeOrderResponse;
    for (let i = 0; i < this.maxPollAttempts && order.status !== 'valid'; i += 1) {
      if (order.status === 'invalid') {
        throw new CertificateError(
          `ACME order became invalid: ${order.error?.detail ?? 'unknown error'}`,
          { statusCode: 502 },
        );
      }
      await sleep(this.pollIntervalMs);
      const pollRes = await this.signedPost(orderUrl, null);
      if (pollRes.status < 200 || pollRes.status >= 300) {
        throw new CertificateError(`Failed to poll ACME order (HTTP ${pollRes.status}).`, {
          statusCode: 502,
        });
      }
      order = JSON.parse(pollRes.body.toString('utf8')) as AcmeOrderResponse;
    }

    if (order.status !== 'valid' || !order.certificate) {
      throw new CertificateError('ACME order did not yield a certificate URL in time.', {
        statusCode: 504,
      });
    }

    const certRes = await this.signedPost(order.certificate, null);
    if (certRes.status < 200 || certRes.status >= 300) {
      throw new CertificateError(`Failed to download issued certificate (HTTP ${certRes.status}).`, {
        statusCode: 502,
      });
    }

    return certRes.body.toString('utf8');
  }
}
