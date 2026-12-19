import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, Rocket } from 'lucide-react';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { DeploymentStateBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatDuration, formatRelativeTime, shortSha } from '../lib/format';
import type { Application, Deployment, DeploymentState } from '../lib/types';

const FILTER_STATES: readonly DeploymentState[] = [
  'QUEUED',
  'BUILDING',
  'STARTING_CANDIDATE',
  'HEALTH_CHECK',
  'PROMOTING',
  'READY',
  'FAILED',
  'CANCELLED',
  'ROLLED_BACK',
];

export function DeploymentsPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();

  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [stateFilter, setStateFilter] = useState('');
  const [appFilter, setAppFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const limit = 25;

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [depRes, appRes] = await Promise.all([
        api.listDeployments(
          {
            page,
            limit,
            ...(stateFilter ? { state: stateFilter } : {}),
            ...(appFilter ? { applicationId: appFilter } : {}),
          },
          signal,
        ),
        can('apps:read') ? api.listApps({ page: 1, limit: 100 }, signal) : Promise.resolve(null),
      ]);
      setDeployments(depRes.items);
      setTotal(depRes.total);
      if (appRes) setApps(appRes.items);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [page, stateFilter, appFilter, can]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const unsub = subscribe('deployment.state_changed', {}, () => void load());
    return () => unsub();
  }, [subscribe, load]);

  const appNameById = useMemo(() => new Map(apps.map((a) => [a.id, a.name])), [apps]);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Deployments</h1>
          <p className="page-subtitle">Build history, promotion status, and live logs across all apps.</p>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="panel">
        <div className="panel-header">
          <div className="toolbar-group">
            <select
              className="select"
              aria-label="Filter by application"
              value={appFilter}
              onChange={(e) => {
                setPage(1);
                setAppFilter(e.target.value);
              }}
            >
              <option value="">All applications</option>
              {apps.map((app) => (
                <option key={app.id} value={app.id}>
                  {app.name}
                </option>
              ))}
            </select>
            <select
              className="select"
              aria-label="Filter by deployment state"
              value={stateFilter}
              onChange={(e) => {
                setPage(1);
                setStateFilter(e.target.value);
              }}
            >
              <option value="">All states</option>
              {FILTER_STATES.map((state) => (
                <option key={state} value={state}>
                  {state}
                </option>
              ))}
            </select>
          </div>
          <span className="cell-sub tabular">
            Showing {deployments.length} of {total}
          </span>
        </div>

        {loading && deployments.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '60%' }} />
            <div className="skeleton" style={{ width: '80%' }} />
          </div>
        ) : deployments.length === 0 ? (
          <EmptyState
            icon={<Rocket size={24} />}
            title="No deployments found"
            text="Trigger a deployment from an application page, or clear your current filters."
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Deployment</th>
                    <th>Application</th>
                    <th>State</th>
                    <th>Source</th>
                    <th>Duration</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {deployments.map((dep) => (
                    <tr key={dep.id}>
                      <td>
                        <Link to={`/deployments/${dep.id}`} className="cell-primary mono">
                          {dep.releaseId}
                        </Link>
                        <div className="cell-sub">{dep.environment}</div>
                      </td>
                      <td>
                        <Link to={`/apps/${dep.applicationId}`}>
                          {appNameById.get(dep.applicationId) ?? dep.applicationId}
                        </Link>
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
    </>
  );
}
