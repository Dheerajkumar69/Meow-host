import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { ConflictError, NotFoundError } from '@meowdeploy/shared';

export interface PersistentVolumeRecord {
  id: string;
  applicationId: string;
  name: string;
  relativePath: string;
  description: string | null;
  sizeBytes: number;
  lastMeasuredAt: string | null;
  createdAt: string;
}

interface RawVolumeRow {
  id: string;
  application_id: string;
  name: string;
  relative_path: string;
  description: string | null;
  size_bytes: number;
  last_measured_at: string | null;
  created_at: string;
}

function toVolume(row: RawVolumeRow): PersistentVolumeRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    name: row.name,
    relativePath: row.relative_path,
    description: row.description,
    sizeBytes: Number(row.size_bytes ?? 0),
    lastMeasuredAt: row.last_measured_at,
    createdAt: row.created_at,
  };
}

export class VolumesRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    applicationId: string;
    name: string;
    relativePath: string;
    description?: string | null;
  }): PersistentVolumeRecord {
    const id = generateId('vol');
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO persistent_volumes (
             id, application_id, name, relative_path, description, size_bytes, created_at
           ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          id,
          input.applicationId,
          input.name.trim(),
          input.relativePath,
          input.description ?? null,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`Volume '${input.name}' already exists for this application.`);
      }
      throw err;
    }
    return this.findById(id)!;
  }

  public findById(id: string): PersistentVolumeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM persistent_volumes WHERE id = ?')
      .get(id) as RawVolumeRow | undefined;
    return row ? toVolume(row) : null;
  }

  public listByApplication(applicationId: string): PersistentVolumeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM persistent_volumes WHERE application_id = ? ORDER BY name ASC')
      .all(applicationId) as unknown as RawVolumeRow[];
    return rows.map(toVolume);
  }

  public updateUsage(id: string, sizeBytes: number, measuredAt = new Date().toISOString()): PersistentVolumeRecord {
    const res = this.db
      .prepare('UPDATE persistent_volumes SET size_bytes = ?, last_measured_at = ? WHERE id = ?')
      .run(Math.max(0, Math.floor(sizeBytes)), measuredAt, id);
    if (res.changes === 0) throw new NotFoundError('Persistent volume', id);
    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM persistent_volumes WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Persistent volume', id);
  }
}
