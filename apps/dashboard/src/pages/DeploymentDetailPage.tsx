import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { RefreshCw, RotateCcw, Square } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ErrorBanner } from '../components/ErrorBanner';
import { LogViewer } from '../components/LogViewer';
import { DeploymentStateBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import {
  formatDuration,
  formatTimestamp,
  getDeploymentLabel,
  getDeploymentTone,
  isActiveDeployment,
  shortSha,
} from '../lib/format';
import { appendLogLines, createLogBuffer, type LogBufferState } from '../lib/log-buffer';
import type {
  Application,
  BuildLogLine,
  Deployment,
  DeploymentEvent,
  LogStream,
} from '../lib/types';

export function DeploymentDetailPage() {
  const { deploymentId } = useParams<{ deploymentId: string }>();
  const { can } = useAuth();
  const { connectionState, subscribe } = useWs();
  const { notify } = useToast();
  const navigate = useNavigate();

  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [app, setApp] = useState<Application | null>(null);
  const [events, setEvents] = useState<DeploymentEvent[]>([]);
  const [logBuffer, setLogBuffer] = useState<LogBufferState>(() => createLogBuffer());
  const lastSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadMetadata = useCallback(async (signal?: AbortSignal) => {
    if (!deploymentId) return;
    setError(null);
    try {
      const [depRes, eventsRes] = await Promise.all([
        api.getDeployment(deploymentId, signal),
        api.getDeploymentEvents(deploymentId, signal),
      ]);
      setDeployment(depRes.deployment);
      setEvents(eventsRes.items);

      if (can('apps:read')) {
        try {
          const appRes = await api.getApp(depRes.deployment.applicationId, signal);
          setApp(appRes.application);
        } catch {
          // App may have been deleted; keep deployment view working.
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [deploymentId, can]);

  const fetchLogsSince = useCallback(
    async (afterSequence: number, signal?: AbortSignal) => {
      if (!deploymentId || !can('logs:read')) return;
      let cursor = afterSequence;
      const limit = 500;
      let collected: BuildLogLine[] = [];

      // Bounded backfill loop (max 6 pages = 3000 lines per sync) to avoid unbounded memory use.
      for (let page = 0; page < 6; page += 1) {
        const res = await api.getDeploymentLogs(deploymentId, { afterSequence: cursor, limit }, signal);
        if (res.items.length === 0) break;
        collected = collected.concat(res.items);
        const last = res.items[res.items.length - 1]!;
        if (last.sequence <= cursor) break;
        cursor = last.sequence;
        if (res.items.length < limit) break;
      }

      if (collected.length > 0) {
        setLogBuffer((prev) => {
          const next = appendLogLines(prev, collected);
          lastSeqRef.current = next.lastSequence;
          return next;
        });
      }
    },
    [deploymentId, can],
  );

  // Initial load for route change
  useEffect(() => {
    setLogBuffer(createLogBuffer());
    lastSeqRef.current = 0;
    const controller = new AbortController();
    void loadMetadata(controller.signal);
    void fetchLogsSince(0, controller.signal).catch(() => {
      // Errors surface via loadMetadata banner when deployment is inaccessible.
    });
    return () => controller.abort();
  }, [deploymentId, loadMetadata, fetchLogsSince]);

  // Live WS subscription for deployment logs & state transitions
  useEffect(() => {
    if (!deploymentId) return;

    const unsubState = subscribe('deployment.state_changed', { deploymentId }, () => {
      void loadMetadata();
    });

    const unsubLog = can('logs:read')
      ? subscribe('deployment.log', { deploymentId }, (payload, timestamp) => {
          const streamRaw = payload.stream;
          const stream: LogStream =
            streamRaw === 'stderr' || streamRaw === 'system' ? streamRaw : 'stdout';
          const sequence = typeof payload.sequence === 'number' ? payload.sequence : 0;
          const line = typeof payload.line === 'string' ? payload.line : '';
          const entry: BuildLogLine = {
            deploymentId,
            sequence,
            stream,
            line,
            createdAt: typeof payload.timestamp === 'string' ? payload.timestamp : timestamp,
          };
          setLogBuffer((prev) => {
            const next = appendLogLines(prev, [entry]);
            lastSeqRef.current = next.lastSequence;
            return next;
          });
        })
      : () => {};

    return () => {
      unsubState();
      unsubLog();
    };
  }, [deploymentId, can, subscribe, loadMetadata]);

  // Tick elapsed duration & fallback poll while active and WS is not connected
  const isActive = deployment ? isActiveDeployment(deployment.state) : false;

  useEffect(() => {
    if (!isActive) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  useEffect(() => {
    if (!isActive || connectionState === 'connected') return;
    const poll = window.setInterval(() => {
      void loadMetadata();
      void fetchLogsSince(lastSeqRef.current).catch(() => {});
    }, 2500);
    return () => window.clearInterval(poll);
  }, [isActive, connectionState, loadMetadata, fetchLogsSince]);

  const handleCancel = async () => {
    if (!deployment) return;
    setActionBusy('cancel');
    try {
      await api.cancelDeployment(deployment.id);
      setConfirmCancel(false);
      notify('Deployment cancellation requested.', 'info');
      await loadMetadata();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRetry = async () => {
    if (!deployment) return;
    setActionBusy('retry');
    try {
      const res = await api.retryDeployment(deployment.id);
      notify('Retry queued.', 'ok');
      navigate(`/deployments/${res.deploymentId}`);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRollback = async () => {
    if (!deployment) return;
    setActionBusy('rollback');
    try {
      const res = await api.rollbackDeployment(deployment.id);
      setConfirmRollback(false);
      notify('Rollback queued.', 'ok');
      navigate(`/deployments/${res.deploymentId}`);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const streamStatusLabel = isActive
    ? connectionState === 'connected'
      ? 'Live stream'
      : 'Polling fallback'
    : 'Complete';
  const streamStatusTone = isActive
    ? connectionState === 'connected'
      ? 'ok'
      : 'warn'
    : 'neutral';

  const canCancel = isActive && can('deployments:cancel');
  const canRetry =
    deployment !== null &&
    (deployment.state === 'FAILED' || deployment.state === 'CANCELLED') &&
    can('deployments:create');
  const canRollback =
    deployment !== null &&
    (deployment.state === 'READY' || deployment.state === 'ROLLED_BACK') &&
    app?.currentReleaseId !== deployment.releaseId &&
    can('deployments:rollback');

  return (
    <>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/deployments">Deployments</Link>
        {app && (
          <>
            <span aria-hidden="true">/</span>
            <Link to={`/apps/${app.id}`}>{app.name}</Link>
          </>
        )}
        <span aria-hidden="true">/</span>
        <span className="breadcrumb-current mono">{deployment?.releaseId ?? deploymentId}</span>
      </nav>

      {error && <ErrorBanner message={error} onRetry={() => void loadMetadata()} />}

      {loading && !deployment ? (
        <div className="panel">
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '40%' }} />
            <div className="skeleton" style={{ width: '80%' }} />
          </div>
        </div>
      ) : deployment ? (
        <>
          <div className="page-header">
            <div className="page-title-group">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="page-title mono">{deployment.releaseId}</h1>
                <DeploymentStateBadge state={deployment.state} />
              </div>
              <p className="page-subtitle">
                {app ? (
                  <>
                    <Link to={`/apps/${app.id}`}>{app.name}</Link> ·{' '}
                  </>
                ) : null}
                {deployment.environment}
                {deployment.prNumber !== null ? ` · PR #${deployment.prNumber}` : ''} · {deployment.sourceType}
                {deployment.branch ? ` · ${deployment.branch}` : ''}
                {deployment.commitSha ? ` (${shortSha(deployment.commitSha)})` : ''}
              </p>
            </div>
            <div className="page-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void loadMetadata();
                  void fetchLogsSince(lastSeqRef.current);
                }}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
              {canCancel && (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  disabled={actionBusy !== null}
                  onClick={() => setConfirmCancel(true)}
                >
                  <Square size={14} aria-hidden="true" />
                  Cancel deploy
                </button>
              )}
              {canRetry && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={actionBusy !== null}
                  onClick={() => void handleRetry()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {actionBusy === 'retry' ? 'Retrying…' : 'Retry deploy'}
                </button>
              )}
              {canRollback && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={actionBusy !== null}
                  onClick={() => setConfirmRollback(true)}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  Roll back to this release
                </button>
              )}
            </div>
          </div>

          {deployment.errorMessage && (
            <ErrorBanner
              tone="danger"
              message={`${deployment.errorMessage}${deployment.exitCode !== null ? ` (exit code ${deployment.exitCode})` : ''}`}
            />
          )}

          <div className="metrics-strip">
            <div className="metric-cell">
              <span className="metric-label">Duration</span>
              <span className="metric-value tabular">
                {formatDuration(deployment.startedAt, deployment.finishedAt, nowMs)}
              </span>
              <span className="metric-meta">{isActive ? 'In progress' : 'Finished'}</span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Commit</span>
              <span className="metric-value mono">{shortSha(deployment.commitSha)}</span>
              <span className="metric-meta mono">{deployment.branch ?? deployment.sourceType}</span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Candidate port</span>
              <span className="metric-value mono tabular">
                {deployment.internalPort ? `127.0.0.1:${deployment.internalPort}` : '—'}
              </span>
              <span className="metric-meta">Loopback only</span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Created</span>
              <span className="metric-value" style={{ fontSize: 14 }}>
                {formatTimestamp(deployment.createdAt)}
              </span>
              <span className="metric-meta">
                {deployment.environment}
                {deployment.prNumber !== null ? ` · PR #${deployment.prNumber}` : ''}
              </span>
            </div>
          </div>

          <div className="grid-detail">
            <section className="panel" aria-labelledby="build-logs-heading">
              <div className="panel-header">
                <h2 id="build-logs-heading" className="panel-title">
                  Build and deployment logs
                </h2>
                <span className="cell-sub tabular">{logBuffer.lines.length} lines</span>
              </div>
              <div className="panel-body">
                {can('logs:read') ? (
                  <LogViewer
                    lines={logBuffer.lines}
                    droppedCount={logBuffer.droppedCount}
                    statusLabel={streamStatusLabel}
                    statusTone={streamStatusTone}
                    emptyText={
                      isActive
                        ? 'Waiting for build output…'
                        : 'No log lines were recorded for this deployment.'
                    }
                  />
                ) : (
                  <p className="muted">Your role does not have permission to read logs.</p>
                )}
              </div>
            </section>

            <section className="panel" aria-labelledby="timeline-heading">
              <div className="panel-header">
                <h2 id="timeline-heading" className="panel-title">
                  State timeline
                </h2>
              </div>
              <div className="panel-body">
                {events.length === 0 ? (
                  <p className="muted">No state transitions recorded yet.</p>
                ) : (
                  <div className="timeline">
                    {events.map((ev) => (
                      <div key={ev.id} className="timeline-item">
                        <div className="timeline-rail" aria-hidden="true">
                          <span className={`timeline-node ${getDeploymentTone(ev.toState)}`} />
                          <span className="timeline-line" />
                        </div>
                        <div className="timeline-content">
                          <span className="timeline-title">{getDeploymentLabel(ev.toState)}</span>
                          <span className="timeline-meta tabular">
                            {formatTimestamp(ev.createdAt)}
                          </span>
                          {ev.reason && <span className="cell-sub">{ev.reason}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>

          <ConfirmDialog
            open={confirmCancel}
            title="Cancel deployment"
            message="Stop this deployment? If a build is running it will be aborted and any previous live release will stay active."
            confirmLabel="Cancel deploy"
            danger
            busy={actionBusy === 'cancel'}
            onConfirm={() => void handleCancel()}
            onCancel={() => setConfirmCancel(false)}
          />

          <ConfirmDialog
            open={confirmRollback}
            title="Roll back release"
            message={`Restore release "${deployment.releaseId}" as the live version without rebuilding?`}
            confirmLabel="Roll back"
            busy={actionBusy === 'rollback'}
            onConfirm={() => void handleRollback()}
            onCancel={() => setConfirmRollback(false)}
          />
        </>
      ) : null}
    </>
  );
}
