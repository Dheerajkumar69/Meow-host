import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  getPlatformPaths,
} from '@meowdeploy/shared';

export interface StoredCertPaths {
  dir: string;
  certPath: string;
  keyPath: string;
}

export class CertificateStorage {
  private readonly certsRoot: string;

  constructor(homeDir: string) {
    this.certsRoot = getPlatformPaths(homeDir).certificates;
    fs.mkdirSync(this.certsRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.certsRoot, 0o700);
  }

  public getPaths(domainId: string): StoredCertPaths {
    const safeId = assertSafeIdentifier(domainId, 'domainId');
    const dir = assertPathWithinBase(this.certsRoot, path.join(this.certsRoot, safeId));
    return {
      dir,
      certPath: path.join(dir, 'fullchain.pem'),
      keyPath: path.join(dir, 'privkey.pem'),
    };
  }

  /**
   * Atomically replaces fullchain.pem and privkey.pem with strict 0600 permissions,
   * preserving a previous copy for safe rollback if live reload fails.
   */
  public writeAtomic(domainId: string, certPem: string, keyPem: string): StoredCertPaths {
    const paths = this.getPaths(domainId);
    fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(paths.dir, 0o700);

    const tmpCert = `${paths.certPath}.tmp-${process.pid}`;
    const tmpKey = `${paths.keyPath}.tmp-${process.pid}`;
    const prevDir = path.join(paths.dir, 'previous');

    try {
      fs.writeFileSync(tmpCert, certPem, { mode: 0o600 });
      fs.chmodSync(tmpCert, 0o600);
      fs.writeFileSync(tmpKey, keyPem, { mode: 0o600 });
      fs.chmodSync(tmpKey, 0o600);

      if (fs.existsSync(paths.certPath) && fs.existsSync(paths.keyPath)) {
        fs.mkdirSync(prevDir, { recursive: true, mode: 0o700 });
        fs.copyFileSync(paths.certPath, path.join(prevDir, 'fullchain.pem'));
        fs.chmodSync(path.join(prevDir, 'fullchain.pem'), 0o600);
        fs.copyFileSync(paths.keyPath, path.join(prevDir, 'privkey.pem'));
        fs.chmodSync(path.join(prevDir, 'privkey.pem'), 0o600);
      }

      fs.renameSync(tmpCert, paths.certPath);
      fs.renameSync(tmpKey, paths.keyPath);
      return paths;
    } finally {
      for (const tmp of [tmpCert, tmpKey]) {
        if (fs.existsSync(tmp)) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // Non-fatal temp cleanup.
          }
        }
      }
    }
  }

  public read(domainId: string): { certPem: string; keyPem: string; paths: StoredCertPaths } | null {
    const paths = this.getPaths(domainId);
    if (!fs.existsSync(paths.certPath) || !fs.existsSync(paths.keyPath)) {
      return null;
    }
    return {
      certPem: fs.readFileSync(paths.certPath, 'utf8'),
      keyPem: fs.readFileSync(paths.keyPath, 'utf8'),
      paths,
    };
  }

  public remove(domainId: string): void {
    const paths = this.getPaths(domainId);
    if (fs.existsSync(paths.dir)) {
      fs.rmSync(paths.dir, { recursive: true, force: true });
    }
  }
}
