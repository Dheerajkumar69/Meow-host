import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, RefreshCw } from 'lucide-react';
import { CreateAppModal } from '../components/CreateAppModal';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { ProjectFormModal } from '../components/ProjectFormModal';
import { CapabilityBadge, DeploymentStateBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import {
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatUptime,
  shortSha,
} from '../lib/format';
import type { Application, Deployment, HealthDetails, Project } from '../lib/types';

const CAPABILITY_DESCRIPTIONS: ReadonlyArray<{
  key: keyof HealthDetails['capabilities'];
  label: string;
  note: (val: string) => string;
}> = [
  {
    key: 'processSupervisor',
    label: 'Process supervisor',
    note: (v) =>
      v === 'AVAILABLE'
        ? 'Connected over user-owned Unix socket.'
        : 'Supervisor daemon is not connected; process start/stop/restart return 501.',
  },
  {
    key: 'deploymentEngine',
    label: 'Deployment engine',
    note: (v) =>
      v === 'AVAILABLE'
        ? 'Atomic symlink promotion and rollback without rebuild enabled.'
        : 'Deployment executor is not attached to this server instance.',
  },
  {
    key: 'runtimeManager',
    label: 'Runtime manager',
    note: (v) =>
      v === 'AVAILABLE'
        ? 'Pinned user-space runtimes with SHA-256 verification.'
        : 'Not initialized on this server instance.',
  },
  {
    key: 'buildCache',
    label: 'Build cache',
    note: (v) =>
      v === 'AVAILABLE' ? 'Bounded local build cache active.' : 'Not initialized.',
  },
  {
    key: 'ingressProxy',
    label: 'User-space ingress proxy',
    note: (v) =>
      v === 'AVAILABLE'
        ? 'HTTP/WebSocket reverse proxy bound on an unprivileged port.'
        : 'Ingress listener is not currently bound.',
  },
  {
    key: 'tlsListener',
    label: 'TLS listener',
    note: (v) =>
      v === 'AVAILABLE'
        ? 'SNI TLS listener bound.'
        : v === 'AVAILABLE_WITH_CONFIGURATION'
          ? 'DNS-01 certificate issuance ready; configure TLS port or upstream TLS.'
          : 'Not configured.',
  },
  {
    key: 'privilegedPorts',
    label: 'Ports 80 and 443',
    note: () =>
      'Blocked under an unprivileged account. Forward from an upstream proxy or grant port capability outside MeowDeploy.',
  },
  {
    key: 'multiTenantIsolation',
    label: 'Multi-tenant isolation',
    note: (v) =>
      v === 'UNSUPPORTED'
        ? 'Single-UID mode: apps share one Unix user and are not strongly isolated. Use only for trusted workloads.'
        : 'Configured with pre-provisioned isolated workers.',
  },
];

export function OverviewPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();
  const navigate = useNavigate();

  const [health, setHealth] = useState<HealthDetails | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [appModalOpen, setAppModalOpen] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [h, p, a, d] = await Promise.all([
        api.getHealthDetails(signal),
        can('projects:read') ? api.listProjects({ page: 1, limit: 50 }, signal) : Promise.resolve(null),
        can('apps:read') ? api.listApps({ page: 1, limit: 100 }, signal) : Promise.resolve(null),
        can('deployments:read')
          ? api.listDeployments({ page: 1, limit: 10 }, signal)
          : Promise.resolve(null),
      ]);
      setHealth(h);
      setProjects(p?.items ?? []);
      setApps(a?.items ?? []);
      setDeployments(d?.items ?? []);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [can]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!can('deployments:read')) return;
    const unsubDeploy = subscribe('deployment.state_changed', {}, () => {
      void load();
    });
    return () => {
      unsubDeploy();
    };
  }, [can, subscribe, load]);

  const appNameById = new Map(apps.map((app) => [app.id, app.name]));

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Overview</h1>
          <p className="page-subtitle">
            Live platform health, host capabilities, and recent deployment activity.
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {can('projects:write') && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setProjectModalOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              Create project
            </button>
          )}
          {can('apps:write') && projects.length > 0 && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setAppModalOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              Create application
            </button>
          )}
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {health && !health.database.ok && (
        <ErrorBanner
          tone="danger"
          message={`Database integrity check reported ${health.database.integrityErrors.length} error(s) and ${health.database.foreignKeyViolations} foreign-key violation(s).`}
        />
      )}

      {health && (
        <div className="metrics-strip" role="region" aria-label="Platform summary">
          <div className="metric-cell">
            <span className="metric-label">Projects</span>
            <span className="metric-value tabular">{health.counts.projects}</span>
            <span className="metric-meta">Total in workspace</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Applications</span>
            <span className="metric-value tabular">{health.counts.applications}</span>
            <span className="metric-meta">{health.counts.domains} domains configured</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Server uptime</span>
            <span className="metric-value tabular">{formatUptime(health.uptimeSeconds)}</span>
            <span className="metric-meta">Node {health.runtime.nodeVersion}</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Memory (RSS)</span>
            <span className="metric-value tabular">{formatBytes(health.runtime.rssBytes)}</span>
            <span className="metric-meta tabular">
              {formatBytes(health.runtime.freeMemoryBytes)} free on host
            </span>
          </div>
        </div>
      )}

      {loading && !health && (
        <div className="panel">
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '40%' }} />
            <div className="skeleton" style={{ width: '75%' }} />
            <div className="skeleton" style={{ width: '60%' }} />
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Recent deployments</h2>
          <Link to="/deployments" className="btn btn-ghost btn-sm">
            View all
          </Link>
        </div>

        {deployments.length === 0 ? (
          <EmptyState
            title="No deployments yet"
            text={
              projects.length === 0
                ? 'Create a project and application, connect a Git repository, and trigger your first deploy.'
                : 'Connect a Git repository on any application to start your first deployment.'
            }
            action={
              can('projects:write') && projects.length === 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setProjectModalOpen(true)}
                >
                  Create project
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
                  <th>State</th>
                  <th>Source</th>
                  <th>Duration</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {deployments.map((dep) => (
                  <tr key={dep.id}>
                    <td>
                      <Link to={`/deployments/${dep.id}`} className="cell-primary">
                        {appNameById.get(dep.applicationId) ?? dep.applicationId}
                      </Link>
                      <div className="cell-sub mono truncate" style={{ maxWidth: 200 }} title={dep.releaseId}>
                        {dep.releaseId}
                      </div>
                    </td>
                    <td>
                      <DeploymentStateBadge state={dep.state} />
                    </td>
                    <td>
                      <span className="mono">{dep.branch ?? dep.sourceType}</span>
                      <div className="cell-sub mono">{shortSha(dep.commitSha)}</div>
                    </td>
                    <td className="tabular">{formatDuration(dep.startedAt, dep.finishedAt)}</td>
                    <td className="tabular muted">{formatRelativeTime(dep.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {health && (
        <div className="panel">
          <div className="panel-header">
            <h2 className="panel-title">Host capabilities and runtime mode</h2>
            <span className="cell-sub mono">
              {health.modes.securityMode} · {health.modes.ingressMode} · {health.modes.startupMode}
            </span>
          </div>
          <div className="cap-list" role="table" aria-label="Host capabilities">
            <div className="cap-row cap-row-head" role="row">
              <span role="columnheader">Capability</span>
              <span role="columnheader">Status</span>
              <span role="columnheader">Details</span>
            </div>
            {CAPABILITY_DESCRIPTIONS.map((item) => {
              const value = health.capabilities[item.key];
              return (
                <div key={item.key} className="cap-row" role="row">
                  <span className="cell-primary" role="cell">{item.label}</span>
                  <span role="cell">
                    <CapabilityBadge status={value} />
                  </span>
                  <span className="muted cap-row-detail" role="cell">{item.note(value)}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <ProjectFormModal
        open={projectModalOpen}
        onClose={() => setProjectModalOpen(false)}
        onSaved={(project) => {
          notify(`Created project ${project.name}.`, 'ok');
          void load();
          navigate(`/projects/${project.id}`);
        }}
      />

      <CreateAppModal
        open={appModalOpen}
        projects={projects}
        onClose={() => setAppModalOpen(false)}
        onCreated={(app) => {
          notify(`Created application ${app.name}.`, 'ok');
          void load();
          navigate(`/apps/${app.id}`);
        }}
      />
    </>
  );
}
