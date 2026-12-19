import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import {
  assertSafeIdentifier,
  ConflictError,
  NotFoundError,
  type EnvEnvironment,
} from '@meowdeploy/shared';

export interface ProjectRecord {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  defaultEnvironment: EnvEnvironment;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  default_environment: EnvEnvironment;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

function toProject(row: RawProjectRow): ProjectRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    defaultEnvironment: row.default_environment,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ProjectsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    slug: string;
    name: string;
    description?: string | null;
    defaultEnvironment?: EnvEnvironment;
    createdBy?: string | null;
  }): ProjectRecord {
    const id = input.id ?? generateId('prj');
    const slug = assertSafeIdentifier(input.slug.trim(), 'project slug');
    const now = new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO projects (id, slug, name, description, default_environment, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          slug,
          input.name.trim(),
          input.description ?? null,
          input.defaultEnvironment ?? 'production',
          input.createdBy ?? null,
          now,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`A project with slug '${slug}' already exists.`);
      }
      throw err;
    }

    return this.findById(id)!;
  }

  public findById(id: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | RawProjectRow
      | undefined;
    return row ? toProject(row) : null;
  }

  public findBySlug(slug: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as
      | RawProjectRow
      | undefined;
    return row ? toProject(row) : null;
  }

  public list(options: { page?: number; limit?: number } = {}): {
    items: ProjectRecord[];
    total: number;
  } {
    const page = options.page ?? 1;
    const limit = options.limit ?? 25;
    const offset = (page - 1) * limit;

    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM projects').get() as {
      count: number;
    };
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as RawProjectRow[];

    return { items: rows.map(toProject), total: Number(totalRow.count) };
  }

  public update(
    id: string,
    patch: { name?: string; description?: string | null; defaultEnvironment?: EnvEnvironment },
  ): ProjectRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Project', id);
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, description = ?, default_environment = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.description !== undefined ? patch.description : existing.description,
        patch.defaultEnvironment ?? existing.defaultEnvironment,
        now,
        id,
      );

    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Project', id);
  }
}
