declare module 'node:sqlite' {
  import type { PathLike } from 'node:fs';

  export interface BackupOptions {
    source?: string | undefined;
    target?: string | undefined;
    rate?: number | undefined;
    progress?: ((progressInfo: { remainingPages: number; totalPages: number }) => void) | undefined;
  }

  /**
   * Online SQLite backup API present in Node.js >=22.16 / >=23.8 / 26.x
   * (absent from @types/node@22.20.8 declarations).
   */
  export function backup(
    sourceDb: DatabaseSync,
    destinationPath: PathLike,
    options?: BackupOptions,
  ): Promise<number>;
}
