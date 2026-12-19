import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Boxes, Pencil, Plus, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CreateAppModal } from '../components/CreateAppModal';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { ProjectFormModal } from '../components/ProjectFormModal';
import { AppStatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { Application, Project } from '../lib/types';

export function ProjectDetailPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { can } = useAuth();
  const { notify } = useToast();
  const navigate = useNavigate();

  const [project, setProject] = useState<Project | null>(null);
  const [apps, setApps] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [createAppOpen, setCreateAppOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!projectId) return;
    setError(null);
    try {
      const [projRes, appsRes] = await Promise.all([
        api.getProject(projectId, signal),
        api.listApps({ projectId, page: 1, limit: 100 }, signal),
      ]);
      setProject(projRes.project);
      setApps(appsRes.items);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleDelete = async () => {
    if (!project) return;
    setDeleteBusy(true);
    try {
      await api.deleteProject(project.id);
      notify(`Deleted project ${project.name}.`, 'ok');
      navigate('/projects');
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
      setDeleteBusy(false);
    }
  };

  return (
    <>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/projects">Projects</Link>
        <span aria-hidden="true">/</span>
        <span className="breadcrumb-current">{project?.name ?? projectId}</span>
      </nav>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {loading && !project ? (
        <div className="panel">
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '35%' }} />
            <div className="skeleton" style={{ width: '65%' }} />
          </div>
        </div>
      ) : project ? (
        <>
          <div className="page-header">
            <div className="page-title-group">
              <h1 className="page-title">{project.name}</h1>
              <p className="page-subtitle">
                <span className="mono">{project.slug}</span> · default environment{' '}
                <strong>{project.defaultEnvironment}</strong>
                {project.description ? ` — ${project.description}` : ''}
              </p>
            </div>
            <div className="page-actions">
              {can('projects:write') && (
                <button type="button" className="btn btn-sm" onClick={() => setEditOpen(true)}>
                  <Pencil size={14} aria-hidden="true" />
                  Edit project
                </button>
              )}
              {can('projects:delete') && (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Delete project
                </button>
              )}
              {can('apps:write') && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setCreateAppOpen(true)}
                >
                  <Plus size={14} aria-hidden="true" />
                  Create application
                </button>
              )}
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <h2 className="panel-title">Applications</h2>
              <span className="cell-sub tabular">{apps.length} total</span>
            </div>

            {apps.length === 0 ? (
              <EmptyState
                icon={<Boxes size={24} />}
                title="No applications in this project"
                text="Create an application, link a Git repository, and deploy it directly from this dashboard."
                action={
                  can('apps:write') ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => setCreateAppOpen(true)}
                    >
                      Create application
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Application</th>
                      <th>Type</th>
                      <th>Status</th>
                      <th>Current release</th>
                      <th>Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {apps.map((app) => (
                      <tr key={app.id}>
                        <td>
                          <Link to={`/apps/${app.id}`} className="cell-primary">
                            {app.name}
                          </Link>
                          <div className="cell-sub mono">{app.slug}</div>
                        </td>
                        <td>
                          <span className="badge badge-neutral">{app.type}</span>
                        </td>
                        <td>
                          <AppStatusBadge status={app.status} />
                        </td>
                        <td className="mono muted">{app.currentReleaseId ?? '—'}</td>
                        <td className="tabular muted">{formatRelativeTime(app.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <ProjectFormModal
            open={editOpen}
            project={project}
            onClose={() => setEditOpen(false)}
            onSaved={(updated) => {
              setProject(updated);
              notify(`Updated project ${updated.name}.`, 'ok');
            }}
          />

          <CreateAppModal
            open={createAppOpen}
            projects={[project]}
            defaultProjectId={project.id}
            onClose={() => setCreateAppOpen(false)}
            onCreated={(app) => {
              notify(`Created application ${app.name}.`, 'ok');
              navigate(`/apps/${app.id}`);
            }}
          />

          <ConfirmDialog
            open={confirmDelete}
            title="Delete project"
            message={`Delete "${project.name}" and all ${apps.length} application(s) inside it? This cannot be undone.`}
            confirmLabel="Delete project"
            danger
            busy={deleteBusy}
            onConfirm={() => void handleDelete()}
            onCancel={() => setConfirmDelete(false)}
          />
        </>
      ) : null}
    </>
  );
}
