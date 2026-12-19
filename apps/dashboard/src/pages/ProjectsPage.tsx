import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FolderKanban, Plus, Search, Trash2, Pencil } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { ProjectFormModal } from '../components/ProjectFormModal';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { Project } from '../lib/types';

export function ProjectsPage() {
  const { can } = useAuth();
  const { notify } = useToast();
  const navigate = useNavigate();

  const [projects, setProjects] = useState<Project[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const limit = 25;

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.listProjects({ page, limit }, signal);
      setProjects(res.items);
      setTotal(res.total);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        (p.description ?? '').toLowerCase().includes(q),
    );
  }, [projects, search]);

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.deleteProject(deleting.id);
      notify(`Deleted project ${deleting.name}.`, 'ok');
      setDeleting(null);
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setDeleteBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Projects</h1>
          <p className="page-subtitle">Group related applications and default deployment environments.</p>
        </div>
        {can('projects:write') && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            Create project
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="panel">
        <div className="panel-header">
          <div className="search-wrap">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              className="input"
              aria-label="Search projects"
              placeholder="Search projects…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <span className="cell-sub tabular">
            Showing {filtered.length} of {total}
          </span>
        </div>

        {loading && projects.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '55%' }} />
            <div className="skeleton" style={{ width: '75%' }} />
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<FolderKanban size={24} />}
            title={projects.length === 0 ? 'No projects yet' : 'No matching projects'}
            text={
              projects.length === 0
                ? 'Projects organize your applications and set the default environment.'
                : 'Try a different search term.'
            }
            action={
              projects.length === 0 && can('projects:write') ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setEditing(null);
                    setFormOpen(true);
                  }}
                >
                  Create project
                </button>
              ) : undefined
            }
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Slug</th>
                    <th>Default environment</th>
                    <th>Updated</th>
                    <th style={{ width: 110 }} />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((project) => (
                    <tr key={project.id}>
                      <td>
                        <Link to={`/projects/${project.id}`} className="cell-primary">
                          {project.name}
                        </Link>
                        {project.description && (
                          <div className="cell-sub truncate" style={{ maxWidth: 320 }}>
                            {project.description}
                          </div>
                        )}
                      </td>
                      <td className="mono muted">{project.slug}</td>
                      <td>
                        <span className="badge badge-neutral">{project.defaultEnvironment}</span>
                      </td>
                      <td className="tabular muted">{formatRelativeTime(project.updatedAt)}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                          {can('projects:write') && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label={`Edit ${project.name}`}
                              onClick={() => {
                                setEditing(project);
                                setFormOpen(true);
                              }}
                            >
                              <Pencil size={14} />
                            </button>
                          )}
                          {can('projects:delete') && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label={`Delete ${project.name}`}
                              onClick={() => setDeleting(project)}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="table-footer">
                <span className="tabular">
                  Page {page} of {totalPages}
                </span>
                <div className="toolbar-group">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <ProjectFormModal
        open={formOpen}
        project={editing}
        onClose={() => setFormOpen(false)}
        onSaved={(project) => {
          notify(editing ? `Updated project ${project.name}.` : `Created project ${project.name}.`, 'ok');
          if (!editing) {
            navigate(`/projects/${project.id}`);
          } else {
            void load();
          }
        }}
      />

      <ConfirmDialog
        open={deleting !== null}
        title="Delete project"
        message={
          deleting
            ? `Delete "${deleting.name}" and all applications inside it? This cannot be undone.`
            : ''
        }
        confirmLabel="Delete project"
        danger
        busy={deleteBusy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}
