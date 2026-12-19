import crypto from 'node:crypto';
import { EncryptionKeyError } from '@meowdeploy/shared';
import type { KeyManager } from './key-manager.js';

const ENVELOPE_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface ParsedEnvelope {
  version: 'v1';
  keyId: string;
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
}

export function isEncryptedEnvelope(value: string): boolean {
  return value.startsWith(`${ENVELOPE_VERSION}:`) && value.split(':').length === 5;
}

export function parseEnvelope(envelope: string): ParsedEnvelope {
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_VERSION) {
    throw new EncryptionKeyError(
      'Encrypted payload has an invalid format.',
      'Envelope does not match v1:<keyId>:<iv>:<tag>:<ciphertext>.',
    );
  }

  const keyId = parts[1]!;
  const iv = Buffer.from(parts[2]!, 'base64url');
  const authTag = Buffer.from(parts[3]!, 'base64url');
  const ciphertext = Buffer.from(parts[4]!, 'base64url');

  if (!keyId || iv.byteLength !== IV_BYTES || authTag.byteLength !== AUTH_TAG_BYTES) {
    throw new EncryptionKeyError(
      'Encrypted payload metadata is invalid or truncated.',
      `Invalid envelope lengths (iv=${iv.byteLength}, tag=${authTag.byteLength}).`,
    );
  }

  return { version: 'v1', keyId, iv, authTag, ciphertext };
}

export function encryptSecret(plaintext: string, keyManager: KeyManager, aad: string): string {
  const activeKey = keyManager.getActiveKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', activeKey.key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    activeKey.id,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptSecret(envelope: string, keyManager: KeyManager, aad: string): string {
  const parsed = parseEnvelope(envelope);
  const keyRecord = keyManager.getKeyById(parsed.keyId);
  if (!keyRecord) {
    throw new EncryptionKeyError(
      'Required encryption key for this secret is missing from the keyring.',
      `Key '${parsed.keyId}' not found.`,
    );
  }

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyRecord.key, parsed.iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(parsed.authTag);
    const decrypted = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    throw new EncryptionKeyError(
      'Failed to decrypt secret: authentication check failed.',
      `AES-GCM decryption failed for key '${parsed.keyId}'.`,
      err,
    );
  }
}

export function reencryptSecret(
  envelope: string,
  keyManager: KeyManager,
  aad: string,
): { envelope: string; rotated: boolean } {
  const parsed = parseEnvelope(envelope);
  const activeKey = keyManager.getActiveKey();
  if (parsed.keyId === activeKey.id) {
    return { envelope, rotated: false };
  }
  const plaintext = decryptSecret(envelope, keyManager, aad);
  return {
    envelope: encryptSecret(plaintext, keyManager, aad),
    rotated: true,
  };
}
