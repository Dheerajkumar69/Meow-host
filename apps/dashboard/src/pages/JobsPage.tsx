import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Clock, History, Play, Plus, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { Application, JobExecution, ScheduledJob } from '../lib/types';

function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

const COMMON_TIMEZONES = ['UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Tokyo'];

export function JobsPage() {
  const { can } = useAuth();
  const { notify } = useToast();
  const { subscribe } = useWs();
  const canWrite = can('jobs:write');

  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [appId, setAppId] = useState('');
  const [cronExpression, setCronExpression] = useState('0 * * * *');
  const [timezone, setTimezone] = useState('UTC');
  const [commandText, setCommandText] = useState('node\n--version');
  const [overlapPolicy, setOverlapPolicy] = useState<'skip' | 'queue'>('skip');
  const [maxRetries, setMaxRetries] = useState(0);
  const [timeoutSec, setTimeoutSec] = useState(300);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [historyJob, setHistoryJob] = useState<ScheduledJob | null>(null);
  const [executions, setExecutions] = useState<JobExecution[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<ScheduledJob | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [jobsRes, appsRes] = await Promise.all([
        api.listJobs(undefined, signal),
        can('apps:read') ? api.listApps({ page: 1, limit: 100 }, signal) : Promise.resolve({ items: [] as Application[] }),
      ]);
      setJobs(jobsRes.items);
      setApps(appsRes.items);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(formatApiErrorMessage(err));
      }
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
    return subscribe('job.execution_changed', {}, () => {
      void load();
    });
  }, [subscribe, load]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const args = commandText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (args.length === 0) {
      setFormError('Enter at least one executable argument (one per line).');
      return;
    }
    setSaving(true);
    try {
      const res = await api.createJob({
        name: name.trim(),
        applicationId: appId || null,
        cronExpression: cronExpression.trim(),
        timezone,
        command: args,
        overlapPolicy,
        maxRetries,
        timeoutMs: Math.max(1, timeoutSec) * 1000,
      });
      setJobs((prev) => [res.job, ...prev]);
      setCreateOpen(false);
      setName('');
      notify(`Created job '${res.job.name}'.`, 'ok');
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async (job: ScheduledJob) => {
    setBusyId(job.id);
    try {
      const res = await api.runJobNow(job.id);
      notify(`Job '${job.name}' finished with status: ${res.execution.status}.`, res.execution.status === 'succeeded' ? 'ok' : 'error');
      void load();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = async (job: ScheduledJob) => {
    setBusyId(job.id);
    try {
      const res = await api.updateJob(job.id, { enabled: !job.enabled });
      setJobs((prev) => prev.map((j) => (j.id === job.id ? res.job : j)));
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const openHistory = async (job: ScheduledJob) => {
    setHistoryJob(job);
    setExecutions([]);
    setHistoryLoading(true);
    try {
      const res = await api.listJobExecutions(job.id, { page: 1, limit: 30 });
      setExecutions(res.items);
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api.deleteJob(deleteTarget.id);
      setJobs((prev) => prev.filter((j) => j.id !== deleteTarget.id));
      setDeleteTarget(null);
      notify(`Deleted job '${deleteTarget.name}'.`, 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Scheduled jobs</h1>
          <p className="page-subtitle">
            Internal timezone-aware cron and one-off jobs executed safely as argument arrays (no system cron, no shell expansion).
          </p>
        </div>
        {canWrite && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            New job
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <section className="panel">
        <div className="panel-body">
          {loading ? (
            <p className="muted">Loading jobs…</p>
          ) : jobs.length === 0 ? (
            <EmptyState
              icon={<Clock size={20} />}
              title="No scheduled jobs yet"
              text="Create recurring cron tasks with overlap prevention, retries, timeouts, and redacted execution history."
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>Schedule</th>
                    <th>Next run</th>
                    <th>Last status</th>
                    <th className="table-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <div style={{ fontWeight: 500 }}>{job.name}</div>
                        <div className="mono cell-sub">{job.command.join(' ')}</div>
                      </td>
                      <td>
                        <div className="mono">{job.runAt ? 'one-off' : job.cronExpression}</div>
                        <div className="cell-sub">{job.timezone} · {job.overlapPolicy}</div>
                      </td>
                      <td className="tabular cell-sub">
                        {job.enabled && job.nextRunAt ? formatRelativeTime(job.nextRunAt) : 'Paused'}
                      </td>
                      <td>
                        {job.lastStatus ? (
                          <StatusBadge
                            tone={job.lastStatus === 'succeeded' ? 'ok' : job.lastStatus === 'skipped' ? 'neutral' : 'danger'}
                            label={job.lastStatus}
                          />
                        ) : (
                          <span className="cell-sub">Never run</span>
                        )}
                      </td>
                      <td className="table-actions">
                        <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                          {canWrite && (
                            <>
                              <button type="button" className="btn btn-sm" disabled={busyId === job.id} onClick={() => void handleRunNow(job)}>
                                <Play size={13} aria-hidden="true" />
                                Run
                              </button>
                              <button type="button" className="btn btn-sm" disabled={busyId === job.id} onClick={() => void handleToggle(job)}>
                                {job.enabled ? 'Pause' : 'Enable'}
                              </button>
                            </>
                          )}
                          <button type="button" className="btn btn-sm" onClick={() => void openHistory(job)}>
                            <History size={13} aria-hidden="true" />
                            History
                          </button>
                          {canWrite && (
                            <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => setDeleteTarget(job)}>
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <Modal open={createOpen} title="Create scheduled job" onClose={() => !saving && setCreateOpen(false)}>
        <form className="form-stack" onSubmit={(e) => void handleCreate(e)}>
          {formError && <ErrorBanner message={formError} />}
          <div className="form-grid">
            <div className="field">
              <label htmlFor="job-name" className="field-label">Name</label>
              <input id="job-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="job-app" className="field-label">Application (optional)</label>
              <select id="job-app" className="input" value={appId} onChange={(e) => setAppId(e.target.value)} disabled={saving}>
                <option value="">Platform-level</option>
                {apps.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({a.slug})</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="job-cron" className="field-label">Cron expression</label>
              <input id="job-cron" className="input mono" value={cronExpression} onChange={(e) => setCronExpression(e.target.value)} required placeholder="*/15 * * * *" disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="job-tz" className="field-label">Timezone</label>
              <input id="job-tz" list="tz-options" className="input mono" value={timezone} onChange={(e) => setTimezone(e.target.value)} required disabled={saving} />
              <datalist id="tz-options">
                {COMMON_TIMEZONES.map((tz) => <option key={tz} value={tz} />)}
              </datalist>
            </div>
            <div className="field field-full">
              <label htmlFor="job-cmd" className="field-label">Command &amp; arguments (one per line, shell: false)</label>
              <textarea id="job-cmd" className="input mono" rows={3} value={commandText} onChange={(e) => setCommandText(e.target.value)} required disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="job-overlap" className="field-label">Overlap policy</label>
              <select id="job-overlap" className="input" value={overlapPolicy} onChange={(e) => setOverlapPolicy(e.target.value as 'skip' | 'queue')} disabled={saving}>
                <option value="skip">Skip overlapping run</option>
                <option value="queue">Queue (bounded)</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="job-retries" className="field-label">Retries (0–5)</label>
              <input id="job-retries" type="number" min={0} max={5} className="input tabular" value={maxRetries} onChange={(e) => setMaxRetries(Number(e.target.value))} disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="job-timeout" className="field-label">Timeout (seconds)</label>
              <input id="job-timeout" type="number" min={1} max={3600} className="input tabular" value={timeoutSec} onChange={(e) => setTimeoutSec(Number(e.target.value))} disabled={saving} />
            </div>
          </div>
          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-sm" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Creating…' : 'Create job'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal open={historyJob !== null} title={historyJob ? `Execution history — ${historyJob.name}` : 'History'} onClose={() => setHistoryJob(null)}>
        {historyLoading ? (
          <p className="muted">Loading history…</p>
        ) : executions.length === 0 ? (
          <p className="muted">No executions recorded yet.</p>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 380, overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Trigger</th>
                  <th>Duration</th>
                  <th>Output / error</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {executions.map((ex) => (
                  <tr key={ex.id}>
                    <td><StatusBadge tone={ex.status === 'succeeded' ? 'ok' : ex.status === 'skipped' ? 'neutral' : 'danger'} label={ex.status} /></td>
                    <td className="cell-sub">{ex.trigger} #{ex.attempt}</td>
                    <td className="tabular cell-sub">{ex.durationMs !== null ? fmtMs(ex.durationMs) : '—'}</td>
                    <td className="mono cell-sub" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>{ex.errorMessage ?? ex.outputExcerpt ?? '—'}</td>
                    <td className="tabular cell-sub">{formatRelativeTime(ex.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete scheduled job"
        message={deleteTarget ? `Delete '${deleteTarget.name}' and its execution history?` : ''}
        confirmLabel="Delete job"
        danger
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
