import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { LogViewer } from '../components/LogViewer';
import { useAuth } from '../context/AuthContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatTimestamp } from '../lib/format';
import type { AuditLogEntry, BuildLogLine, RuntimeLogEntry } from '../lib/types';

function toLogLines(entries: readonly RuntimeLogEntry[]): BuildLogLine[] {
  return entries.map((entry, idx) => ({
    deploymentId: 'platform',
    sequence: idx + 1,
    stream: entry.level === 'error' ? 'stderr' : entry.level === 'warn' ? 'system' : 'stdout',
    line: `${entry.timestamp} [${entry.level}] ${entry.component}: ${entry.message}${entry.fields ? ` ${JSON.stringify(entry.fields)}` : ''}`,
    createdAt: entry.timestamp,
  }));
}

export function ActivityPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();

  const canAudit = can('audit:read');
  const canLogs = can('logs:read');
  const [activeTab, setActiveTab] = useState<'audit' | 'logs'>(canAudit ? 'audit' : 'logs');

  // Audit state
  const [auditItems, setAuditItems] = useState<AuditLogEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditPage, setAuditPage] = useState(1);
  const [actionFilter, setActionFilter] = useState('');
  const [resourceFilter, setResourceFilter] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(canAudit);
  const [auditError, setAuditError] = useState<string | null>(null);

  // Platform logs state
  const [logs, setLogs] = useState<RuntimeLogEntry[]>([]);
  const [bufferSize, setBufferSize] = useState(0);
  const [bufferCapacity, setBufferCapacity] = useState(0);
  const [levelFilter, setLevelFilter] = useState<'' | 'debug' | 'info' | 'warn' | 'error'>('');
  const [componentFilter, setComponentFilter] = useState('');
  const [logSearch, setLogSearch] = useState('');
  const [logsLoading, setLogsLoading] = useState(canLogs);
  const [logsError, setLogsError] = useState<string | null>(null);

  const auditLimit = 25;

  const loadAudit = useCallback(async (signal?: AbortSignal) => {
    if (!canAudit) return;
    setAuditError(null);
    try {
      const res = await api.listAuditLogs(
        {
          page: auditPage,
          limit: auditLimit,
          ...(actionFilter.trim() ? { action: actionFilter.trim() } : {}),
          ...(resourceFilter.trim() ? { resourceType: resourceFilter.trim() } : {}),
        },
        signal,
      );
      setAuditItems(res.items);
      setAuditTotal(res.total);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setAuditError(formatApiErrorMessage(err));
    } finally {
      setAuditLoading(false);
    }
  }, [canAudit, auditPage, actionFilter, resourceFilter]);

  const loadLogs = useCallback(async (signal?: AbortSignal) => {
    if (!canLogs) return;
    setLogsError(null);
    try {
      const res = await api.listPlatformLogs(
        {
          ...(levelFilter ? { level: levelFilter } : {}),
          ...(componentFilter.trim() ? { component: componentFilter.trim() } : {}),
          ...(logSearch.trim() ? { search: logSearch.trim() } : {}),
          limit: 300,
        },
        signal,
      );
      setLogs(res.items);
      setBufferSize(res.bufferSize);
      setBufferCapacity(res.bufferCapacity);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setLogsError(formatApiErrorMessage(err));
    } finally {
      setLogsLoading(false);
    }
  }, [canLogs, levelFilter, componentFilter, logSearch]);

  useEffect(() => {
    const controller = new AbortController();
    void loadAudit(controller.signal);
    return () => controller.abort();
  }, [loadAudit]);

  useEffect(() => {
    const controller = new AbortController();
    void loadLogs(controller.signal);
    return () => controller.abort();
  }, [loadLogs]);

  useEffect(() => {
    if (!canAudit) return;
    let timer: number | null = null;
    const unsub = subscribe('audit.recorded', {}, () => {
      if (auditPage !== 1) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void loadAudit();
      }, 300);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unsub();
    };
  }, [canAudit, auditPage, subscribe, loadAudit]);

  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / auditLimit));

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Activity</h1>
          <p className="page-subtitle">
            Redacted audit trail and bounded platform server logs.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void (activeTab === 'audit' ? loadAudit() : loadLogs())}
        >
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <div className="tabs" role="tablist" aria-label="Activity sections">
        {canAudit && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'audit'}
            className="tab"
            onClick={() => setActiveTab('audit')}
          >
            Audit log
          </button>
        )}
        {canLogs && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'logs'}
            className="tab"
            onClick={() => setActiveTab('logs')}
          >
            Platform logs
          </button>
        )}
      </div>

      {activeTab === 'audit' && canAudit ? (
        <>
          {auditError && <ErrorBanner message={auditError} onRetry={() => void loadAudit()} />}
          <section className="panel" aria-labelledby="audit-heading">
            <div className="panel-header">
              <div className="toolbar-group">
                <input
                  type="search"
                  className="input"
                  style={{ width: 200, height: 34, minHeight: 34, fontSize: 13 }}
                  aria-label="Filter by action"
                  placeholder="Action (e.g. env.upserted)"
                  value={actionFilter}
                  onChange={(e) => {
                    setAuditPage(1);
                    setActionFilter(e.target.value);
                  }}
                />
                <input
                  type="search"
                  className="input"
                  style={{ width: 170, height: 34, minHeight: 34, fontSize: 13 }}
                  aria-label="Filter by resource type"
                  placeholder="Resource type"
                  value={resourceFilter}
                  onChange={(e) => {
                    setAuditPage(1);
                    setResourceFilter(e.target.value);
                  }}
                />
              </div>
              <span className="cell-sub tabular">
                Showing {auditItems.length} of {auditTotal}
              </span>
            </div>

            {auditLoading && auditItems.length === 0 ? (
              <div className="panel-body form-stack">
                <div className="skeleton" style={{ width: '55%' }} />
                <div className="skeleton" style={{ width: '75%' }} />
              </div>
            ) : auditItems.length === 0 ? (
              <EmptyState
                title="No audit events match"
                text="Try clearing the action or resource filters."
              />
            ) : (
              <>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Action</th>
                        <th>Summary</th>
                        <th>Resource</th>
                        <th>Actor</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditItems.map((entry) => (
                        <tr key={entry.id}>
                          <td className="tabular muted" style={{ whiteSpace: 'nowrap' }}>
                            {formatTimestamp(entry.createdAt)}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm mono"
                              style={{ paddingLeft: 4, paddingRight: 4 }}
                              onClick={() =>
                                setExpandedId((prev) => (prev === entry.id ? null : entry.id))
                              }
                            >
                              {entry.action}
                            </button>
                          </td>
                          <td>
                            <div>{entry.summary}</div>
                            {expandedId === entry.id && entry.metadata && (
                              <pre className="json-details">
                                {JSON.stringify(entry.metadata, null, 2)}
                              </pre>
                            )}
                          </td>
                          <td className="mono muted">
                            {entry.resourceType}
                            {entry.resourceId ? `:${entry.resourceId}` : ''}
                          </td>
                          <td className="muted">
                            {entry.actorRole ?? 'system'}
                            {entry.ipAddress && <div className="cell-sub mono">{entry.ipAddress}</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {auditTotalPages > 1 && (
                  <div className="table-footer">
                    <span className="tabular">
                      Page {auditPage} of {auditTotalPages}
                    </span>
                    <div className="toolbar-group">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={auditPage <= 1}
                        onClick={() => setAuditPage((p) => p - 1)}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={auditPage >= auditTotalPages}
                        onClick={() => setAuditPage((p) => p + 1)}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </>
      ) : (
        <>
          {logsError && <ErrorBanner message={logsError} onRetry={() => void loadLogs()} />}
          <section className="panel" aria-labelledby="platform-logs-heading">
            <div className="panel-header">
              <div className="toolbar-group">
                <select
                  className="select"
                  aria-label="Filter log level"
                  value={levelFilter}
                  onChange={(e) =>
                    setLevelFilter(e.target.value as '' | 'debug' | 'info' | 'warn' | 'error')
                  }
                >
                  <option value="">All levels</option>
                  <option value="debug">debug</option>
                  <option value="info">info</option>
                  <option value="warn">warn</option>
                  <option value="error">error</option>
                </select>
                <input
                  type="search"
                  className="input"
                  style={{ width: 170, height: 34, minHeight: 34, fontSize: 13 }}
                  aria-label="Filter by component"
                  placeholder="Component"
                  value={componentFilter}
                  onChange={(e) => setComponentFilter(e.target.value)}
                />
                <input
                  type="search"
                  className="input"
                  style={{ width: 180, height: 34, minHeight: 34, fontSize: 13 }}
                  aria-label="Search platform logs"
                  placeholder="Search message…"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                />
              </div>
              <span className="cell-sub tabular">
                Ring buffer: {bufferSize} / {bufferCapacity}
              </span>
            </div>
            <div className="panel-body">
              {logsLoading && logs.length === 0 ? (
                <div className="skeleton" style={{ width: '60%' }} />
              ) : (
                <LogViewer
                  lines={toLogLines(logs)}
                  emptyText="No platform log entries match the current filter."
                />
              )}
            </div>
          </section>
        </>
      )}
    </>
  );
}
