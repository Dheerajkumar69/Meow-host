import crypto from 'node:crypto';
import { CertificateError } from '@meowdeploy/shared';
import type { CertificateValidationResult } from './types.js';

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    const sub: number[] = [val & 0x7f];
    val >>>= 7;
    while (val > 0) {
      sub.unshift((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    out.push(...sub);
  }
  return derTag(0x06, Buffer.from(out));
}

function derInteger(bytes: Buffer): Buffer {
  const buf = bytes.length === 0 ? Buffer.from([0]) : bytes;
  const needsPad = (buf[0]! & 0x80) !== 0;
  return derTag(0x02, needsPad ? Buffer.concat([Buffer.from([0]), buf]) : buf);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

export function generateEcdsaKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/**
 * Pure-Node minimal RFC 2986 PKCS#10 DER CSR builder for ECDSA P-256 with X.509v3 SAN DNS entries.
 */
export function buildCsrDer(hostnames: readonly string[], privateKeyPem: string): Buffer {
  if (hostnames.length === 0) {
    throw new CertificateError('At least one hostname is required to generate a CSR.');
  }
  const normalized = hostnames.map((h) => h.trim().toLowerCase().replace(/\.$/, ''));
  for (const host of normalized) {
    if (!host || /[\s\r\n\0]/.test(host) || host.length > 253) {
      throw new CertificateError(`Invalid hostname '${host}' for CSR generation.`);
    }
  }

  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const publicKeyDer = crypto.createPublicKey(privateKey).export({
    type: 'spki',
    format: 'der',
  });

  // Subject: CN=<primary hostname>
  const cnAttr = derSequence(derOid('2.5.4.3'), derUtf8String(normalized[0]!));
  const subject = derSequence(derSet(cnAttr));

  // X.509v3 subjectAltName extension (OID 2.5.29.17)
  const sanEntries = normalized.map((dnsName) => derTag(0x82, Buffer.from(dnsName, 'ascii')));
  const sanExtValue = derOctetString(derSequence(...sanEntries));
  const sanExtension = derSequence(derOid('2.5.29.17'), sanExtValue);
  const extensionsSeq = derSequence(sanExtension);
  const extReqAttr = derSequence(derOid('1.2.840.113549.1.9.14'), derSet(extensionsSeq));
  const attributes = derTag(0xa0, extReqAttr);

  const certReqInfo = derSequence(
    derInteger(Buffer.from([0])),
    subject,
    Buffer.from(publicKeyDer),
    attributes,
  );

  // Signature algorithm: ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const sigAlg = derSequence(derOid('1.2.840.10045.4.3.2'));
  const signature = crypto.sign('sha256', certReqInfo, privateKey);

  return derSequence(certReqInfo, sigAlg, derBitString(signature));
}

export function extractSanDnsNames(cert: crypto.X509Certificate): string[] {
  const san = cert.subjectAltName;
  if (!san) return [];
  const names: string[] = [];
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('DNS:')) {
      names.push(trimmed.slice(4).trim().toLowerCase().replace(/\.$/, ''));
    }
  }
  return names;
}

/**
 * RFC 6125 single-label wildcard DNS matching.
 */
export function hostnameMatchesCertPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  const pat = pattern.trim().toLowerCase().replace(/\.$/, '');
  if (!host || !pat) return false;

  if (host === pat) return true;
  if (!pat.startsWith('*.')) return false;

  const base = pat.slice(2);
  const baseLabels = base.split('.');
  const hostLabels = host.split('.');
  if (baseLabels.length < 2) return false;
  if (hostLabels.length !== baseLabels.length + 1) return false;
  return hostLabels.slice(1).join('.') === base;
}

export function validateCertificateBundle(
  certPem: string,
  keyPem: string,
  expectedHostname: string,
  options: { now?: Date; expiryWarningDays?: number } = {},
): CertificateValidationResult {
  const now = options.now ?? new Date();
  const warningDays = options.expiryWarningDays ?? 30;
  const errors: string[] = [];

  let cert: crypto.X509Certificate;
  try {
    cert = new crypto.X509Certificate(certPem);
  } catch (err) {
    throw new CertificateError(
      'Certificate PEM is invalid or could not be parsed.',
      { cause: err },
    );
  }

  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey(keyPem);
  } catch (err) {
    throw new CertificateError(
      'Private key PEM is invalid or could not be parsed.',
      { cause: err },
    );
  }

  // Verify public key of cert matches the provided private key.
  let keyMatches = false;
  try {
    const certSpki = cert.publicKey.export({ type: 'spki', format: 'der' });
    const privSpki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    keyMatches =
      certSpki.length === privSpki.length &&
      crypto.timingSafeEqual(Buffer.from(certSpki), Buffer.from(privSpki));
  } catch {
    keyMatches = false;
  }
  if (!keyMatches) {
    errors.push('Certificate public key does not match the provided private key.');
  }

  const sanNames = extractSanDnsNames(cert);
  const normalizedTarget = expectedHostname.trim().toLowerCase().replace(/\.$/, '');
  const patterns = sanNames.length > 0 ? sanNames : [];
  if (patterns.length === 0) {
    const cnMatch = /(?:^|\n)CN=([^\n]+)/.exec(cert.subject);
    if (cnMatch?.[1]) patterns.push(cnMatch[1].trim().toLowerCase());
  }

  const hostnameMatches = normalizedTarget.startsWith('*.')
    ? patterns.some((p) => p === normalizedTarget)
    : patterns.some((p) => hostnameMatchesCertPattern(normalizedTarget, p));
  if (!hostnameMatches) {
    errors.push(
      `Certificate does not cover hostname '${normalizedTarget}' (found: ${patterns.join(', ') || 'none'}).`,
    );
  }

  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  const nowMs = now.getTime();
  const notYetValid = nowMs < validFromMs;
  const expired = nowMs >= validToMs;
  const daysRemaining = Math.floor((validToMs - nowMs) / (24 * 60 * 60 * 1000));
  const expiringSoon = !expired && daysRemaining <= warningDays;

  if (notYetValid) {
    errors.push(`Certificate is not valid until ${new Date(validFromMs).toISOString()}.`);
  }
  if (expired) {
    errors.push(`Certificate expired on ${new Date(validToMs).toISOString()}.`);
  }

  return {
    valid: errors.length === 0,
    hostnameMatches,
    keyMatches,
    expired,
    notYetValid,
    expiringSoon,
    issuer: cert.issuer,
    subject: cert.subject,
    subjectAltNames: sanNames,
    fingerprint256: cert.fingerprint256,
    issuedAt: new Date(validFromMs).toISOString(),
    expiresAt: new Date(validToMs).toISOString(),
    daysRemaining,
    errors,
  };
}
