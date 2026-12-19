import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Boxes, Plus, Search } from 'lucide-react';
import { CreateAppModal } from '../components/CreateAppModal';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { AppStatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { Application, Project } from '../lib/types';

export function AppsPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();
  const navigate = useNavigate();

  const [projects, setProjects] = useState<Project[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [total, setTotal] = useState(0);
  const [projectFilter, setProjectFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [projRes, appRes] = await Promise.all([
        can('projects:read') ? api.listProjects({ page: 1, limit: 100 }, signal) : Promise.resolve(null),
        api.listApps(
          {
            page: 1,
            limit: 100,
            ...(projectFilter ? { projectId: projectFilter } : {}),
          },
          signal,
        ),
      ]);
      setProjects(projRes?.items ?? []);
      setApps(appRes.items);
      setTotal(appRes.total);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [can, projectFilter]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const unsub1 = subscribe('deployment.state_changed', {}, () => void load());
    const unsub2 = subscribe('process.state_changed', {}, () => void load());
    return () => {
      unsub1();
      unsub2();
    };
  }, [subscribe, load]);

  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => {
      if (typeFilter && app.type !== typeFilter) return false;
      if (!q) return true;
      return app.name.toLowerCase().includes(q) || app.slug.toLowerCase().includes(q);
    });
  }, [apps, typeFilter, search]);

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Applications</h1>
          <p className="page-subtitle">Manage server, static, and worker workloads across projects.</p>
        </div>
        {can('apps:write') && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={projects.length === 0}
            title={projects.length === 0 ? 'Create a project first' : undefined}
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={14} aria-hidden="true" />
            Create application
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="panel">
        <div className="panel-header">
          <div className="toolbar">
            <div className="toolbar-group">
              <div className="search-wrap">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  className="input"
                  aria-label="Search applications"
                  placeholder="Search applications…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select
                className="select"
                aria-label="Filter by project"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <select
                className="select"
                aria-label="Filter by runtime type"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
              >
                <option value="">All types</option>
                <option value="server">Server</option>
                <option value="static">Static</option>
                <option value="worker">Worker</option>
              </select>
            </div>
          </div>
          <span className="cell-sub tabular">
            Showing {filtered.length} of {total}
          </span>
        </div>

        {loading && apps.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '50%' }} />
            <div className="skeleton" style={{ width: '70%' }} />
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Boxes size={24} />}
            title={apps.length === 0 ? 'No applications yet' : 'No matching applications'}
            text={
              projects.length === 0
                ? 'Create a project first, then add your first application.'
                : apps.length === 0
                  ? 'Add a server, static site, or worker application to start deploying.'
                  : 'Adjust your search or filters to see more applications.'
            }
            action={
              projects.length === 0 ? (
                <Link to="/projects" className="btn btn-primary btn-sm">
                  Go to projects
                </Link>
              ) : can('apps:write') && apps.length === 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setCreateOpen(true)}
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
                  <th>Project</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Release</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((app) => (
                  <tr key={app.id}>
                    <td>
                      <Link to={`/apps/${app.id}`} className="cell-primary">
                        {app.name}
                      </Link>
                      <div className="cell-sub mono">{app.slug}</div>
                    </td>
                    <td>
                      <Link to={`/projects/${app.projectId}`} className="muted">
                        {projectNameById.get(app.projectId) ?? app.projectId}
                      </Link>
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

      <CreateAppModal
        open={createOpen}
        projects={projects}
        defaultProjectId={projectFilter || undefined}
        onClose={() => setCreateOpen(false)}
        onCreated={(app) => {
          notify(`Created application ${app.name}.`, 'ok');
          navigate(`/apps/${app.id}`);
        }}
      />
    </>
  );
}
