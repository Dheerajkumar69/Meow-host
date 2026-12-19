import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EncryptionKeyError } from '@meowdeploy/shared';

export const MASTER_KEY_BYTES = 32;
const KEY_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

export interface EncryptionKeyRecord {
  id: string;
  key: Buffer;
  status: 'active' | 'retired';
  createdAt: string;
}

interface SerializedKeyEntry {
  keyBase64: string;
  status: 'active' | 'retired';
  createdAt: string;
}

interface SerializedKeyring {
  version: 1;
  activeKeyId: string;
  keys: Record<string, SerializedKeyEntry>;
}

export interface KeyManager {
  getActiveKey(): EncryptionKeyRecord;
  getKeyById(keyId: string): EncryptionKeyRecord | undefined;
  listKeyIds(): string[];
  rotateKey?(): EncryptionKeyRecord;
}

function generateKeyId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `k-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

function parseKeyBase64(keyBase64: string, keyId: string): Buffer {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new EncryptionKeyError(
      'Invalid encryption key identifier.',
      `Key ID failed validation: ${JSON.stringify(keyId)}`,
    );
  }
  const normalized = keyBase64.trim();
  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.byteLength !== MASTER_KEY_BYTES) {
    throw new EncryptionKeyError(
      'Invalid encryption key material.',
      `Key '${keyId}' must decode to ${MASTER_KEY_BYTES} bytes, got ${decoded.byteLength}.`,
    );
  }
  return decoded;
}

function fsyncDirectory(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems do not support fsync on directories.
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function writeFileAtomicPrivate(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${crypto.randomBytes(8).toString('hex')}`);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'w', 0o600);
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
    fsyncDirectory(dir);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

function parseKeyring(raw: string, filePath: string): SerializedKeyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new EncryptionKeyError(
      'Encryption keyring file is corrupted and cannot be parsed.',
      `Corrupted keyring JSON at ${filePath}`,
      err,
    );
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new EncryptionKeyError(
      'Encryption keyring file has an invalid format.',
      `Expected object in keyring at ${filePath}`,
    );
  }

  const candidate = parsed as Partial<SerializedKeyring>;
  if (candidate.version !== 1 || typeof candidate.activeKeyId !== 'string' || typeof candidate.keys !== 'object' || candidate.keys === null) {
    throw new EncryptionKeyError(
      'Encryption keyring file has an unsupported version or structure.',
      `Invalid keyring metadata at ${filePath}`,
    );
  }

  if (!KEY_ID_PATTERN.test(candidate.activeKeyId)) {
    throw new EncryptionKeyError(
      'Encryption keyring contains an invalid active key ID.',
      `Invalid activeKeyId in ${filePath}`,
    );
  }

  const activeEntry = candidate.keys[candidate.activeKeyId];
  if (!activeEntry || typeof activeEntry.keyBase64 !== 'string') {
    throw new EncryptionKeyError(
      'Encryption keyring is missing its active key entry.',
      `Missing active key '${candidate.activeKeyId}' in ${filePath}`,
    );
  }

  for (const [id, entry] of Object.entries(candidate.keys)) {
    if (
      !entry ||
      typeof entry.keyBase64 !== 'string' ||
      (entry.status !== 'active' && entry.status !== 'retired') ||
      typeof entry.createdAt !== 'string'
    ) {
      throw new EncryptionKeyError(
        'Encryption keyring contains an invalid key entry.',
        `Invalid key entry '${id}' in ${filePath}`,
      );
    }
    parseKeyBase64(entry.keyBase64, id);
  }

  return candidate as SerializedKeyring;
}

export interface FileKeyManagerOptions {
  filePath: string;
  allowCreate?: boolean;
  strictPermissions?: boolean;
}

export class FileKeyManager implements KeyManager {
  public readonly filePath: string;
  private activeKeyId: string;
  private readonly keys = new Map<string, EncryptionKeyRecord>();

  private constructor(filePath: string, data: SerializedKeyring) {
    this.filePath = filePath;
    this.activeKeyId = data.activeKeyId;
    for (const [id, entry] of Object.entries(data.keys)) {
      this.keys.set(id, {
        id,
        key: parseKeyBase64(entry.keyBase64, id),
        status: entry.status,
        createdAt: entry.createdAt,
      });
    }
  }

  public static load(options: FileKeyManagerOptions): FileKeyManager {
    const filePath = path.resolve(options.filePath);
    const allowCreate = options.allowCreate ?? false;
    const strictPermissions = options.strictPermissions ?? true;

    if (!fs.existsSync(filePath)) {
      if (!allowCreate) {
        throw new EncryptionKeyError(
          'Encryption keyring file is missing. Refusing to generate a replacement key automatically.',
          `Missing keyring file at ${filePath}`,
        );
      }

      const keyId = generateKeyId();
      const createdAt = new Date().toISOString();
      const fresh: SerializedKeyring = {
        version: 1,
        activeKeyId: keyId,
        keys: {
          [keyId]: {
            keyBase64: crypto.randomBytes(MASTER_KEY_BYTES).toString('base64'),
            status: 'active',
            createdAt,
          },
        },
      };
      writeFileAtomicPrivate(filePath, `${JSON.stringify(fresh, null, 2)}\n`);
      return new FileKeyManager(filePath, fresh);
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new EncryptionKeyError(
        'Encryption keyring path is not a regular file.',
        `Keyring path is not a file: ${filePath}`,
      );
    }
    if (strictPermissions && (stat.mode & 0o077) !== 0) {
      throw new EncryptionKeyError(
        'Encryption keyring file permissions are too permissive. Set mode 0600 before starting.',
        `Insecure keyring mode ${(stat.mode & 0o777).toString(8)} at ${filePath}`,
      );
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const data = parseKeyring(raw, filePath);
    return new FileKeyManager(filePath, data);
  }

  public getActiveKey(): EncryptionKeyRecord {
    const record = this.keys.get(this.activeKeyId);
    if (!record) {
      throw new EncryptionKeyError('Active encryption key is unavailable.');
    }
    return { ...record, key: Buffer.from(record.key) };
  }

  public getKeyById(keyId: string): EncryptionKeyRecord | undefined {
    const record = this.keys.get(keyId);
    if (!record) return undefined;
    return { ...record, key: Buffer.from(record.key) };
  }

  public listKeyIds(): string[] {
    return [...this.keys.keys()];
  }

  public rotateKey(): EncryptionKeyRecord {
    const newKeyId = generateKeyId();
    const createdAt = new Date().toISOString();
    const newKey = crypto.randomBytes(MASTER_KEY_BYTES);

    const serializedKeys: Record<string, SerializedKeyEntry> = {};
    for (const [id, record] of this.keys.entries()) {
      serializedKeys[id] = {
        keyBase64: record.key.toString('base64'),
        status: 'retired',
        createdAt: record.createdAt,
      };
    }
    serializedKeys[newKeyId] = {
      keyBase64: newKey.toString('base64'),
      status: 'active',
      createdAt,
    };

    const nextKeyring: SerializedKeyring = {
      version: 1,
      activeKeyId: newKeyId,
      keys: serializedKeys,
    };

    writeFileAtomicPrivate(this.filePath, `${JSON.stringify(nextKeyring, null, 2)}\n`);

    for (const [id, record] of this.keys.entries()) {
      this.keys.set(id, { ...record, status: 'retired' });
    }
    const created: EncryptionKeyRecord = {
      id: newKeyId,
      key: newKey,
      status: 'active',
      createdAt,
    };
    this.keys.set(newKeyId, created);
    this.activeKeyId = newKeyId;

    return { ...created, key: Buffer.from(created.key) };
  }
}

export class EnvKeyManager implements KeyManager {
  private readonly activeKeyId: string;
  private readonly keys = new Map<string, EncryptionKeyRecord>();

  constructor(env: Readonly<Record<string, string | undefined>> = process.env) {
    const masterBase64 = env.MEOWDEPLOY_MASTER_KEY;
    if (!masterBase64 || masterBase64.trim() === '') {
      throw new EncryptionKeyError('MEOWDEPLOY_MASTER_KEY environment variable is not set.');
    }

    const activeId = env.MEOWDEPLOY_MASTER_KEY_ID?.trim() || 'env-v1';
    const createdAt = new Date().toISOString();
    this.activeKeyId = activeId;
    this.keys.set(activeId, {
      id: activeId,
      key: parseKeyBase64(masterBase64, activeId),
      status: 'active',
      createdAt,
    });

    const legacyRaw = env.MEOWDEPLOY_LEGACY_KEYS?.trim();
    if (legacyRaw) {
      for (const pair of legacyRaw.split(',')) {
        const trimmed = pair.trim();
        if (!trimmed) continue;
        const sep = trimmed.indexOf(':');
        if (sep <= 0) {
          throw new EncryptionKeyError(
            'MEOWDEPLOY_LEGACY_KEYS entry must use keyId:base64 format.',
          );
        }
        const id = trimmed.slice(0, sep).trim();
        const keyBase64 = trimmed.slice(sep + 1).trim();
        if (id === activeId) continue;
        this.keys.set(id, {
          id,
          key: parseKeyBase64(keyBase64, id),
          status: 'retired',
          createdAt,
        });
      }
    }
  }

  public getActiveKey(): EncryptionKeyRecord {
    const record = this.keys.get(this.activeKeyId)!;
    return { ...record, key: Buffer.from(record.key) };
  }

  public getKeyById(keyId: string): EncryptionKeyRecord | undefined {
    const record = this.keys.get(keyId);
    if (!record) return undefined;
    return { ...record, key: Buffer.from(record.key) };
  }

  public listKeyIds(): string[] {
    return [...this.keys.keys()];
  }
}

export class StaticKeyManager implements KeyManager {
  private activeKeyId: string;
  private readonly keys = new Map<string, EncryptionKeyRecord>();

  constructor(key?: Buffer, keyId = 'test-v1') {
    const material = key ? Buffer.from(key) : crypto.randomBytes(MASTER_KEY_BYTES);
    if (material.byteLength !== MASTER_KEY_BYTES) {
      throw new EncryptionKeyError(`Static key must be ${MASTER_KEY_BYTES} bytes.`);
    }
    this.activeKeyId = keyId;
    this.keys.set(keyId, {
      id: keyId,
      key: material,
      status: 'active',
      createdAt: new Date().toISOString(),
    });
  }

  public getActiveKey(): EncryptionKeyRecord {
    const record = this.keys.get(this.activeKeyId)!;
    return { ...record, key: Buffer.from(record.key) };
  }

  public getKeyById(keyId: string): EncryptionKeyRecord | undefined {
    const record = this.keys.get(keyId);
    if (!record) return undefined;
    return { ...record, key: Buffer.from(record.key) };
  }

  public listKeyIds(): string[] {
    return [...this.keys.keys()];
  }

  public rotateKey(): EncryptionKeyRecord {
    const newId = generateKeyId();
    for (const [id, record] of this.keys.entries()) {
      this.keys.set(id, { ...record, status: 'retired' });
    }
    const created: EncryptionKeyRecord = {
      id: newId,
      key: crypto.randomBytes(MASTER_KEY_BYTES),
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    this.keys.set(newId, created);
    this.activeKeyId = newId;
    return { ...created, key: Buffer.from(created.key) };
  }
}

export function loadKeyManagerFromConfig(options: {
  keyringPath: string;
  env?: Readonly<Record<string, string | undefined>>;
  allowCreate?: boolean;
}): KeyManager {
  const env = options.env ?? process.env;
  if (env.MEOWDEPLOY_MASTER_KEY && env.MEOWDEPLOY_MASTER_KEY.trim() !== '') {
    return new EnvKeyManager(env);
  }
  return FileKeyManager.load({
    filePath: options.keyringPath,
    ...(options.allowCreate !== undefined ? { allowCreate: options.allowCreate } : {}),
  });
}
