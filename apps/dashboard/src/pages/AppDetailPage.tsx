import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ScanSearch,
  Square,
  Trash2,
} from 'lucide-react';
import { AppDomainsPanel } from '../components/AppDomainsPanel';
import { AppEnvPanel } from '../components/AppEnvPanel';
import { AppGitAutomationPanel } from '../components/AppGitAutomationPanel';
import { AppMetricsPanel } from '../components/AppMetricsPanel';
import { AppStoragePanel } from '../components/AppStoragePanel';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ErrorBanner } from '../components/ErrorBanner';
import { LogViewer } from '../components/LogViewer';
import { RepoPickerModal } from '../components/RepoPickerModal';
import { AppStatusBadge, DeploymentStateBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { ApiError, formatApiErrorMessage } from '../lib/api-error';
import { formatDuration, formatRelativeTime, shortSha } from '../lib/format';
import type {
  AppProcessResponse,
  Application,
  BuildLogLine,
  Deployment,
  DetectionResult,
  GitCredentialMetadata,
  ReleaseInfo,
  RemoteBranchSummary,
  Repository,
  RestartPolicy,
  RuntimeLogEntry,
} from '../lib/types';

function toLogLines(entries: readonly RuntimeLogEntry[], appId: string): BuildLogLine[] {
  return entries.map((entry, idx) => ({
    deploymentId: appId,
    sequence: idx + 1,
    stream: entry.level === 'error' ? 'stderr' : entry.level === 'warn' ? 'system' : 'stdout',
    line: `${entry.timestamp} [${entry.level}] ${entry.component}: ${entry.message}`,
    createdAt: entry.timestamp,
  }));
}

export function AppDetailPage() {
  const { appId } = useParams<{ appId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();
  const navigate = useNavigate();

  const rawTab = searchParams.get('tab');
  const activeTab: 'general' | 'git' | 'env' | 'domains' | 'storage' | 'metrics' =
    rawTab === 'git' && can('apps:read')
      ? 'git'
      : rawTab === 'env' && can('env:read_keys')
        ? 'env'
        : rawTab === 'domains' && can('domains:read')
          ? 'domains'
          : rawTab === 'storage' && can('apps:read')
            ? 'storage'
            : rawTab === 'metrics' && can('apps:read')
              ? 'metrics'
              : 'general';
  const setActiveTab = (next: 'general' | 'git' | 'env' | 'domains' | 'storage' | 'metrics') => {
    setSearchParams(next === 'general' ? {} : { tab: next }, { replace: true });
  };

  const [detection, setDetection] = useState<DetectionResult | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [detectBusy, setDetectBusy] = useState(false);

  const [app, setApp] = useState<Application | null>(null);
  const [repository, setRepository] = useState<Repository | null>(null);
  const [processInfo, setProcessInfo] = useState<AppProcessResponse | null>(null);
  const [runtimeLogs, setRuntimeLogs] = useState<RuntimeLogEntry[]>([]);
  const [runtimeLogsNote, setRuntimeLogsNote] = useState<string | null>(null);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [releases, setReleases] = useState<ReleaseInfo[]>([]);
  const [releasesNote, setReleasesNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // Repo form
  const [repoUrl, setRepoUrl] = useState('');
  const [repoBranch, setRepoBranch] = useState('main');
  const [repoCredentialId, setRepoCredentialId] = useState<string>('');
  const [repoAutoDeploy, setRepoAutoDeploy] = useState(false);
  const [repoPreviewEnabled, setRepoPreviewEnabled] = useState(false);
  const [repoPreviewBaseDomain, setRepoPreviewBaseDomain] = useState('');
  const [repoMaxPreviews, setRepoMaxPreviews] = useState(5);
  const [repoReportStatus, setRepoReportStatus] = useState(false);
  const [repoApiBaseUrl, setRepoApiBaseUrl] = useState('');
  const [gitCredentials, setGitCredentials] = useState<GitCredentialMetadata[]>([]);
  const [remoteBranches, setRemoteBranches] = useState<RemoteBranchSummary[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [repoSaving, setRepoSaving] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [confirmDisconnectRepo, setConfirmDisconnectRepo] = useState(false);

  // Config form
  const [cfgName, setCfgName] = useState('');
  const [cfgRoot, setCfgRoot] = useState('.');
  const [cfgInstall, setCfgInstall] = useState('');
  const [cfgBuild, setCfgBuild] = useState('');
  const [cfgStart, setCfgStart] = useState('');
  const [cfgOutput, setCfgOutput] = useState('');
  const [cfgHealthPath, setCfgHealthPath] = useState('/');
  const [cfgRestart, setCfgRestart] = useState<RestartPolicy>('on_failure');
  const [cfgMaxRestarts, setCfgMaxRestarts] = useState(5);
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgError, setCfgError] = useState<string | null>(null);

  // Confirmations
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<ReleaseInfo | null>(null);

  const hydrateForms = useCallback((loadedApp: Application, loadedRepo: Repository | null) => {
    setCfgName(loadedApp.name);
    setCfgRoot(loadedApp.rootDirectory);
    setCfgInstall(loadedApp.installCommand ?? '');
    setCfgBuild(loadedApp.buildCommand ?? '');
    setCfgStart(loadedApp.startCommand ?? '');
    setCfgOutput(loadedApp.outputDirectory ?? '');
    setCfgHealthPath(loadedApp.healthCheck.path ?? '/');
    setCfgRestart(loadedApp.restartPolicy);
    setCfgMaxRestarts(loadedApp.maxRestarts);

    setRepoUrl(loadedRepo?.remoteUrl ?? '');
    setRepoBranch(loadedRepo?.defaultBranch ?? 'main');
    setRepoCredentialId(loadedRepo?.credentialId ?? '');
    setRepoAutoDeploy(loadedRepo?.autoDeploy ?? false);
    setRepoPreviewEnabled(loadedRepo?.previewEnabled ?? false);
    setRepoPreviewBaseDomain(loadedRepo?.previewBaseDomain ?? '');
    setRepoMaxPreviews(loadedRepo?.maxActivePreviews ?? 5);
    setRepoReportStatus(loadedRepo?.reportCommitStatus ?? false);
    setRepoApiBaseUrl(loadedRepo?.apiBaseUrl ?? '');
  }, []);

  const load = useCallback(async (signal?: AbortSignal, refreshForms = false) => {
    if (!appId) return;
    setError(null);
    try {
      const [appRes, repoRes, procRes, depRes, credsRes] = await Promise.all([
        api.getApp(appId, signal),
        api.getAppRepository(appId, signal),
        api.getAppProcess(appId, signal),
        can('deployments:read')
          ? api.listAppDeployments(appId, { page: 1, limit: 20 }, signal)
          : Promise.resolve(null),
        api.listGitCredentials(undefined, signal).catch(() => ({ items: [] })),
      ]);

      setApp(appRes.application);
      setRepository(repoRes.repository);
      setProcessInfo(procRes);
      setGitCredentials(credsRes.items);
      if (depRes) setDeployments(depRes.items);
      if (refreshForms) {
        hydrateForms(appRes.application, repoRes.repository);
      }

      if (can('deployments:read')) {
        try {
          const relRes = await api.listAppReleases(appId, signal);
          setReleases(relRes.items);
          setReleasesNote(null);
        } catch (err) {
          if (err instanceof ApiError && err.status === 501) {
            setReleases([]);
            setReleasesNote(err.message);
          } else if (!(err instanceof DOMException && err.name === 'AbortError')) {
            setReleasesNote(formatApiErrorMessage(err));
          }
        }
      }

      if (
        can('logs:read') &&
        appRes.application.type !== 'static' &&
        procRes.supervisorConnected &&
        (procRes.live !== null || procRes.latestRecord !== null)
      ) {
        try {
          const logRes = await api.getAppProcessLogs(appId, 200, signal);
          setRuntimeLogs(logRes.items);
          setRuntimeLogsNote(null);
        } catch (err) {
          if (err instanceof ApiError && (err.status === 501 || err.status === 404)) {
            setRuntimeLogs([]);
            setRuntimeLogsNote('No runtime logs recorded yet.');
          } else if (!(err instanceof DOMException && err.name === 'AbortError')) {
            setRuntimeLogsNote(formatApiErrorMessage(err));
          }
        }
      } else if (!procRes.supervisorConnected && appRes.application.type !== 'static') {
        setRuntimeLogs([]);
        setRuntimeLogsNote('Process supervisor is not connected; runtime logs are unavailable.');
      } else if (appRes.application.type !== 'static') {
        setRuntimeLogs([]);
        setRuntimeLogsNote('No process has been started yet; runtime logs will appear after first start.');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [appId, can, hydrateForms]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal, true);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!appId) return;
    const unsub1 = subscribe('deployment.state_changed', { appId }, () => void load(undefined, false));
    const unsub2 = subscribe('process.state_changed', { appId }, () => void load(undefined, false));
    const unsub3 = subscribe('process.health_changed', { appId }, () => void load(undefined, false));
    return () => {
      unsub1();
      unsub2();
      unsub3();
    };
  }, [appId, subscribe, load]);

  const handleSaveRepo = async (event: FormEvent) => {
    event.preventDefault();
    if (!appId) return;
    setRepoError(null);
    setRepoSaving(true);
    try {
      const res = await api.upsertAppRepository(appId, {
        remoteUrl: repoUrl.trim(),
        defaultBranch: repoBranch.trim() || 'main',
        credentialId: repoCredentialId || null,
        autoDeploy: repoAutoDeploy,
        previewEnabled: repoPreviewEnabled,
        previewBaseDomain: repoPreviewBaseDomain.trim() || null,
        maxActivePreviews: Math.min(50, Math.max(1, repoMaxPreviews || 5)),
        reportCommitStatus: repoReportStatus,
        apiBaseUrl: repoApiBaseUrl.trim() || null,
      });
      setRepository(res.repository);
      hydrateForms(app!, res.repository);
      notify('Repository settings saved.', 'ok');
    } catch (err) {
      setRepoError(formatApiErrorMessage(err));
    } finally {
      setRepoSaving(false);
    }
  };

  const handleLoadBranches = async () => {
    if (!appId || !repository) return;
    setBranchesLoading(true);
    setRepoError(null);
    try {
      const res = await api.listAppBranches(appId);
      setRemoteBranches(res.items);
      notify(`Loaded ${res.items.length} branch(es) via ${res.source === 'api' ? 'provider API' : 'git ls-remote'}.`, 'ok');
    } catch (err) {
      setRepoError(formatApiErrorMessage(err));
    } finally {
      setBranchesLoading(false);
    }
  };

  const handleDisconnectRepo = async () => {
    if (!appId) return;
    setActionBusy('repo-delete');
    try {
      await api.deleteAppRepository(appId);
      setRepository(null);
      setRepoUrl('');
      setRepoBranch('main');
      setRepoCredentialId('');
      setRepoAutoDeploy(false);
      setRepoPreviewEnabled(false);
      setRepoPreviewBaseDomain('');
      setRepoMaxPreviews(5);
      setRepoReportStatus(false);
      setRepoApiBaseUrl('');
      setRemoteBranches([]);
      setConfirmDisconnectRepo(false);
      notify('Repository disconnected.', 'ok');
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const handleSaveConfig = async (event: FormEvent) => {
    event.preventDefault();
    if (!app) return;
    setCfgError(null);
    setCfgSaving(true);
    try {
      const res = await api.updateApp(app.id, {
        name: cfgName.trim(),
        rootDirectory: cfgRoot.trim() || '.',
        installCommand: cfgInstall.trim() || null,
        buildCommand: cfgBuild.trim() || null,
        startCommand: app.type === 'static' ? null : cfgStart.trim() || null,
        outputDirectory: cfgOutput.trim() || null,
        restartPolicy: cfgRestart,
        maxRestarts: cfgMaxRestarts,
        ...(app.type === 'server'
          ? { healthCheck: { type: 'http', path: cfgHealthPath.trim() || '/' } }
          : {}),
      });
      setApp(res.application);
      hydrateForms(res.application, repository);
      notify('Application configuration saved.', 'ok');
    } catch (err) {
      setCfgError(formatApiErrorMessage(err));
    } finally {
      setCfgSaving(false);
    }
  };

  const handleDeploy = async () => {
    if (!app) return;
    setActionBusy('deploy');
    try {
      const res = await api.triggerDeployment(app.id, {
        branch: repository?.defaultBranch,
      });
      notify('Deployment queued.', 'ok');
      navigate(`/deployments/${res.deploymentId}`);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const handleControl = async (action: 'start' | 'stop' | 'restart') => {
    if (!app) return;
    setActionBusy(action);
    try {
      const res =
        action === 'start'
          ? await api.startApp(app.id)
          : action === 'stop'
            ? await api.stopApp(app.id)
            : await api.restartApp(app.id);

      if (action === 'start' && 'deploymentId' in res && typeof res.deploymentId === 'string') {
        notify('Starting application from current release.', 'ok');
        navigate(`/deployments/${res.deploymentId}`);
        return;
      }

      notify(
        action === 'start'
          ? 'Application started.'
          : action === 'stop'
            ? 'Application stopped.'
            : 'Application restarted.',
        'ok',
      );
      await load(undefined, false);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRollback = async () => {
    if (!rollbackTarget?.deploymentId) return;
    setActionBusy('rollback');
    try {
      const res = await api.rollbackDeployment(rollbackTarget.deploymentId);
      setRollbackTarget(null);
      notify(`Rolling back to ${rollbackTarget.releaseId}.`, 'ok');
      navigate(`/deployments/${res.deploymentId}`);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
      setActionBusy(null);
    }
  };

  const handleDeleteApp = async () => {
    if (!app) return;
    setActionBusy('delete');
    try {
      await api.deleteApp(app.id);
      notify(`Deleted application ${app.name}.`, 'ok');
      navigate(`/projects/${app.projectId}`);
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
      setActionBusy(null);
    }
  };

  const handleDetect = async () => {
    if (!app) return;
    setDetectBusy(true);
    setDetectError(null);
    setDetection(null);
    try {
      const result = await api.detectAppFramework(app.id, cfgRoot.trim() || '.');
      setDetection(result);
    } catch (err) {
      setDetectError(formatApiErrorMessage(err));
    } finally {
      setDetectBusy(false);
    }
  };

  const applyDetection = () => {
    if (!detection) return;
    if (detection.installCommand) setCfgInstall(detection.installCommand.join(' '));
    if (detection.buildCommand) setCfgBuild(detection.buildCommand.join(' '));
    if (detection.startCommand && app?.type !== 'static') {
      setCfgStart(detection.startCommand.join(' '));
    }
    if (detection.outputDirectory) setCfgOutput(detection.outputDirectory);
    notify('Applied detected commands. Click Save configuration to persist.', 'info');
  };

  const live = processInfo?.live ?? null;
  const isRunning = live?.status === 'running' || live?.status === 'starting';

  return (
    <>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/apps">Applications</Link>
        <span aria-hidden="true">/</span>
        <span className="breadcrumb-current">{app?.name ?? appId}</span>
      </nav>

      {error && <ErrorBanner message={error} onRetry={() => void load(undefined, true)} />}

      {loading && !app ? (
        <div className="panel">
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '35%' }} />
            <div className="skeleton" style={{ width: '70%' }} />
          </div>
        </div>
      ) : app ? (
        <>
          <div className="page-header">
            <div className="page-title-group">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="page-title">{app.name}</h1>
                <AppStatusBadge status={app.status} />
                <span className="badge badge-neutral">{app.type}</span>
              </div>
              <p className="page-subtitle">
                <span className="mono">{app.slug}</span> · current release{' '}
                <span className="mono">{app.currentReleaseId ?? 'none'}</span>
              </p>
            </div>
            <div className="page-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void load(undefined, false)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
              {can('apps:control') && app.type !== 'static' && (
                <>
                  {!isRunning ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={actionBusy !== null || !processInfo?.supervisorConnected}
                      title={!processInfo?.supervisorConnected ? 'Process supervisor not connected' : undefined}
                      onClick={() => void handleControl('start')}
                    >
                      <Play size={14} aria-hidden="true" />
                      {actionBusy === 'start' ? 'Starting…' : 'Start'}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleControl('restart')}
                      >
                        <RotateCcw size={14} aria-hidden="true" />
                        {actionBusy === 'restart' ? 'Restarting…' : 'Restart'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-outline btn-sm"
                        disabled={actionBusy !== null}
                        onClick={() => void handleControl('stop')}
                      >
                        <Square size={14} aria-hidden="true" />
                        {actionBusy === 'stop' ? 'Stopping…' : 'Stop'}
                      </button>
                    </>
                  )}
                </>
              )}
              {can('deployments:create') && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={actionBusy !== null || !repository}
                  title={!repository ? 'Connect a Git repository first' : undefined}
                  onClick={() => void handleDeploy()}
                >
                  <Rocket size={14} aria-hidden="true" />
                  {actionBusy === 'deploy' ? 'Starting deploy…' : 'Deploy now'}
                </button>
              )}
            </div>
          </div>

          <div className="tabs" role="tablist" aria-label="Application sections">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'general'}
              className="tab"
              onClick={() => setActiveTab('general')}
            >
              General
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'git'}
              className="tab"
              onClick={() => setActiveTab('git')}
            >
              Git &amp; Previews
            </button>
            {can('env:read_keys') && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'env'}
                className="tab"
                onClick={() => setActiveTab('env')}
              >
                Environment
              </button>
            )}
            {can('domains:read') && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'domains'}
                className="tab"
                onClick={() => setActiveTab('domains')}
              >
                Domains
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'storage'}
              className="tab"
              onClick={() => setActiveTab('storage')}
            >
              Storage
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'metrics'}
              className="tab"
              onClick={() => setActiveTab('metrics')}
            >
              Metrics
            </button>
          </div>

          {activeTab === 'storage' ? (
            <AppStoragePanel appId={app.id} />
          ) : activeTab === 'metrics' ? (
            <AppMetricsPanel appId={app.id} />
          ) : activeTab === 'git' ? (
            <AppGitAutomationPanel
              appId={app.id}
              repository={repository}
              onRepositoryUpdated={(next) => {
                setRepository(next);
                hydrateForms(app, next);
              }}
            />
          ) : activeTab === 'env' ? (
            <AppEnvPanel appId={app.id} />
          ) : activeTab === 'domains' ? (
            <AppDomainsPanel appId={app.id} />
          ) : (
          <>
          {app.type === 'worker' && (
            <ErrorBanner
              tone="info"
              message="Background worker application — runs continuously without exposing an HTTP ingress port."
            />
          )}
          {!repository && (
            <ErrorBanner
              tone="info"
              message="Connect a Git repository below before triggering a deployment."
            />
          )}

          <div className="grid-detail">
            <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
              {/* Source Repository */}
              <section className="panel" aria-labelledby="repo-heading">
                <div className="panel-header">
                  <h2 id="repo-heading" className="panel-title">
                    Source repository
                  </h2>
                  {repository && (
                    <span className="badge badge-ok">{repository.provider}</span>
                  )}
                </div>
                <div className="panel-body">
                  <form className="form-stack" onSubmit={(e) => void handleSaveRepo(e)}>
                    {repoError && <ErrorBanner message={repoError} />}
                    <div className="form-grid">
                      <div className="field field-full">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <label htmlFor="repo-url" className="field-label">
                            Git HTTPS URL
                          </label>
                          {can('apps:write') && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setPickerOpen(true)}
                            >
                              Browse repos
                            </button>
                          )}
                        </div>
                        <input
                          id="repo-url"
                          className="input mono"
                          value={repoUrl}
                          onChange={(e) => setRepoUrl(e.target.value)}
                          placeholder="https://github.com/owner/repo.git"
                          disabled={!can('apps:write') || repoSaving}
                          required
                        />
                        <span className="field-hint">
                          Public HTTPS URLs only. Private/loopback hosts and embedded URL credentials are blocked.
                        </span>
                      </div>

                      <div className="field">
                        <label htmlFor="repo-cred" className="field-label">
                          Provider credential
                        </label>
                        <select
                          id="repo-cred"
                          className="input"
                          value={repoCredentialId}
                          onChange={(e) => setRepoCredentialId(e.target.value)}
                          disabled={!can('apps:write') || repoSaving}
                        >
                          <option value="">None (public repository)</option>
                          {gitCredentials.map((cred) => (
                            <option key={cred.id} value={cred.id}>
                              {cred.label} ({cred.provider})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="field">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <label htmlFor="repo-branch" className="field-label">
                            Default branch
                          </label>
                          {repository && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => void handleLoadBranches()}
                              disabled={branchesLoading}
                              style={{ padding: '0 6px', height: 22 }}
                            >
                              {branchesLoading ? 'Loading…' : 'Fetch branches'}
                            </button>
                          )}
                        </div>
                        <input
                          id="repo-branch"
                          list="repo-branch-options"
                          className="input mono"
                          value={repoBranch}
                          onChange={(e) => setRepoBranch(e.target.value)}
                          placeholder="main"
                          disabled={!can('apps:write') || repoSaving}
                          required
                        />
                        <datalist id="repo-branch-options">
                          {remoteBranches.map((b) => (
                            <option key={b.name} value={b.name} />
                          ))}
                        </datalist>
                      </div>

                      <div className="field">
                        <label htmlFor="repo-preview-domain" className="field-label">
                          Preview base domain (optional)
                        </label>
                        <input
                          id="repo-preview-domain"
                          className="input mono"
                          value={repoPreviewBaseDomain}
                          onChange={(e) => setRepoPreviewBaseDomain(e.target.value)}
                          placeholder="preview.example.com"
                          disabled={!can('apps:write') || repoSaving}
                        />
                        <span className="field-hint">
                          Creates pr-&lt;num&gt;-&lt;slug&gt;.&lt;domain&gt; when ingress is bound.
                        </span>
                      </div>

                      <div className="field">
                        <label htmlFor="repo-max-previews" className="field-label">
                          Max active previews
                        </label>
                        <input
                          id="repo-max-previews"
                          type="number"
                          min={1}
                          max={50}
                          className="input tabular"
                          value={repoMaxPreviews}
                          onChange={(e) => setRepoMaxPreviews(Number(e.target.value))}
                          disabled={!can('apps:write') || repoSaving}
                        />
                      </div>

                      <div className="field field-full">
                        <label htmlFor="repo-api-base" className="field-label">
                          Custom HTTPS API URL (optional, self-hosted GitLab/GHE)
                        </label>
                        <input
                          id="repo-api-base"
                          className="input mono"
                          value={repoApiBaseUrl}
                          onChange={(e) => setRepoApiBaseUrl(e.target.value)}
                          placeholder="https://gitlab.example.com/api/v4"
                          disabled={!can('apps:write') || repoSaving}
                        />
                      </div>

                      <div className="field field-full" style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-4)' }}>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={repoAutoDeploy}
                            onChange={(e) => setRepoAutoDeploy(e.target.checked)}
                            disabled={!can('apps:write') || repoSaving}
                          />
                          <span>Push-to-deploy default branch</span>
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={repoPreviewEnabled}
                            onChange={(e) => setRepoPreviewEnabled(e.target.checked)}
                            disabled={!can('apps:write') || repoSaving}
                          />
                          <span>Pull request previews</span>
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={repoReportStatus}
                            onChange={(e) => setRepoReportStatus(e.target.checked)}
                            disabled={!can('apps:write') || repoSaving}
                          />
                          <span>Report commit statuses</span>
                        </label>
                      </div>
                    </div>

                    {can('apps:write') && (
                      <div className="toolbar">
                        <div className="toolbar-group">
                          <button type="submit" className="btn btn-primary btn-sm" disabled={repoSaving}>
                            {repoSaving
                              ? 'Saving…'
                              : repository
                                ? 'Update repository'
                                : 'Connect repository'}
                          </button>
                          {repository && (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-sm"
                              disabled={actionBusy === 'repo-delete'}
                              onClick={() => setConfirmDisconnectRepo(true)}
                            >
                              Disconnect
                            </button>
                          )}
                        </div>
                        {repository?.lastSyncedAt && (
                          <span className="cell-sub tabular">
                            Last synced {formatRelativeTime(repository.lastSyncedAt)}
                          </span>
                        )}
                      </div>
                    )}
                  </form>
                </div>
              </section>

              {/* Build & Runtime Configuration */}
              <section className="panel" aria-labelledby="cfg-heading">
                <div className="panel-header">
                  <h2 id="cfg-heading" className="panel-title">
                    Build and runtime configuration
                  </h2>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={detectBusy}
                    onClick={() => void handleDetect()}
                  >
                    <ScanSearch size={14} aria-hidden="true" />
                    {detectBusy ? 'Detecting…' : 'Detect framework'}
                  </button>
                </div>
                <div className="panel-body">
                  {detectError && (
                    <div style={{ marginBottom: 'var(--space-4)' }}>
                      <ErrorBanner tone="warn" message={detectError} />
                    </div>
                  )}
                  {detection && (
                    <div
                      className="banner banner-info"
                      style={{ marginBottom: 'var(--space-4)', flexDirection: 'column', gap: 8 }}
                    >
                      <div className="toolbar" style={{ width: '100%' }}>
                        <span>
                          Detected <strong>{detection.framework}</strong> ({detection.confidence} confidence) ·{' '}
                          {detection.runtime} · compatibility: <strong>{detection.compatibility.status}</strong>
                        </span>
                        {can('apps:write') && (
                          <button type="button" className="btn btn-sm" onClick={applyDetection}>
                            Apply commands
                          </button>
                        )}
                      </div>
                      {detection.warnings.length > 0 && (
                        <span className="cell-sub">{detection.warnings.join(' ')}</span>
                      )}
                    </div>
                  )}
                  <form className="form-grid" onSubmit={(e) => void handleSaveConfig(e)}>
                    {cfgError && (
                      <div className="field-full">
                        <ErrorBanner message={cfgError} />
                      </div>
                    )}
                    <div className="field">
                      <label htmlFor="cfg-name" className="field-label">
                        Name
                      </label>
                      <input
                        id="cfg-name"
                        className="input"
                        value={cfgName}
                        onChange={(e) => setCfgName(e.target.value)}
                        disabled={!can('apps:write') || cfgSaving}
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="cfg-root" className="field-label">
                        Root directory
                      </label>
                      <input
                        id="cfg-root"
                        className="input mono"
                        value={cfgRoot}
                        onChange={(e) => setCfgRoot(e.target.value)}
                        disabled={!can('apps:write') || cfgSaving}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="cfg-install" className="field-label">
                        Install command
                      </label>
                      <input
                        id="cfg-install"
                        className="input mono"
                        value={cfgInstall}
                        onChange={(e) => setCfgInstall(e.target.value)}
                        placeholder="auto-detect"
                        disabled={!can('apps:write') || cfgSaving}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="cfg-build" className="field-label">
                        Build command
                      </label>
                      <input
                        id="cfg-build"
                        className="input mono"
                        value={cfgBuild}
                        onChange={(e) => setCfgBuild(e.target.value)}
                        placeholder="auto-detect"
                        disabled={!can('apps:write') || cfgSaving}
                      />
                    </div>
                    {app.type === 'static' ? (
                      <div className="field field-full">
                        <label htmlFor="cfg-output" className="field-label">
                          Output directory
                        </label>
                        <input
                          id="cfg-output"
                          className="input mono"
                          value={cfgOutput}
                          onChange={(e) => setCfgOutput(e.target.value)}
                          placeholder="dist"
                          disabled={!can('apps:write') || cfgSaving}
                        />
                      </div>
                    ) : (
                      <div className="field field-full">
                        <label htmlFor="cfg-start" className="field-label">
                          Start command
                        </label>
                        <input
                          id="cfg-start"
                          className="input mono"
                          value={cfgStart}
                          onChange={(e) => setCfgStart(e.target.value)}
                          placeholder="auto-detect"
                          disabled={!can('apps:write') || cfgSaving}
                        />
                      </div>
                    )}
                    {app.type === 'server' && (
                      <div className="field">
                        <label htmlFor="cfg-health" className="field-label">
                          HTTP health check path
                        </label>
                        <input
                          id="cfg-health"
                          className="input mono"
                          value={cfgHealthPath}
                          onChange={(e) => setCfgHealthPath(e.target.value)}
                          disabled={!can('apps:write') || cfgSaving}
                        />
                      </div>
                    )}
                    <div className="field">
                      <label htmlFor="cfg-restart" className="field-label">
                        Restart policy
                      </label>
                      <select
                        id="cfg-restart"
                        className="select"
                        value={cfgRestart}
                        onChange={(e) => setCfgRestart(e.target.value as RestartPolicy)}
                        disabled={!can('apps:write') || cfgSaving}
                      >
                        <option value="on_failure">On failure</option>
                        <option value="always">Always</option>
                        <option value="never">Never</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="cfg-max-restarts" className="field-label">
                        Max restarts
                      </label>
                      <input
                        id="cfg-max-restarts"
                        type="number"
                        min={0}
                        max={50}
                        className="input tabular"
                        value={cfgMaxRestarts}
                        onChange={(e) => setCfgMaxRestarts(Number(e.target.value))}
                        disabled={!can('apps:write') || cfgSaving}
                      />
                    </div>
                    {can('apps:write') && (
                      <div className="field-full">
                        <button type="submit" className="btn btn-primary btn-sm" disabled={cfgSaving}>
                          {cfgSaving ? 'Saving…' : 'Save configuration'}
                        </button>
                      </div>
                    )}
                  </form>
                </div>
              </section>

              {/* Deployments History */}
              <section className="panel" aria-labelledby="deps-heading">
                <div className="panel-header">
                  <h2 id="deps-heading" className="panel-title">
                    Deployments
                  </h2>
                  <span className="cell-sub tabular">{deployments.length} shown</span>
                </div>
                {deployments.length === 0 ? (
                  <div className="panel-body muted">No deployments recorded for this application yet.</div>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Release</th>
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
                              <div className="cell-sub">
                                {dep.environment}
                                {dep.prNumber !== null ? ` · PR #${dep.prNumber}` : ''}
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
              </section>

              {/* Runtime Logs */}
              {app.type !== 'static' && (
                <section className="panel" aria-labelledby="rt-logs-heading">
                  <div className="panel-header">
                    <h2 id="rt-logs-heading" className="panel-title">
                      Runtime logs
                    </h2>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void load(undefined, false)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      Refresh
                    </button>
                  </div>
                  <div className="panel-body">
                    {runtimeLogsNote ? (
                      <p className="muted">{runtimeLogsNote}</p>
                    ) : (
                      <LogViewer
                        lines={toLogLines(runtimeLogs, app.id)}
                        compact
                        emptyText="No runtime log entries yet."
                      />
                    )}
                  </div>
                </section>
              )}
            </div>

            {/* Right sidebar column */}
            <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
              {/* Process Status */}
              <section className="panel" aria-labelledby="proc-heading">
                <div className="panel-header">
                  <h2 id="proc-heading" className="panel-title">
                    Process status
                  </h2>
                  {processInfo?.supervisorConnected ? (
                    <StatusBadge tone="ok" label="Supervisor connected" />
                  ) : (
                    <StatusBadge tone="warn" label="Disconnected" />
                  )}
                </div>
                <div className="panel-body">
                  {app.type === 'static' ? (
                    <p className="muted">
                      Static applications have no long-running process. They are served directly by ingress from the current release directory.
                    </p>
                  ) : live ? (
                    <div className="kv-list" style={{ gridTemplateColumns: '1fr 1fr' }}>
                      <div className="kv-item">
                        <span className="kv-label">State</span>
                        <span className="kv-value">{live.status}</span>
                      </div>
                      <div className="kv-item">
                        <span className="kv-label">PID</span>
                        <span className="kv-value mono tabular">{live.pid ?? '—'}</span>
                      </div>
                      <div className="kv-item">
                        <span className="kv-label">Loopback port</span>
                        <span className="kv-value mono tabular">
                          {live.internalPort ? `${live.host}:${live.internalPort}` : '—'}
                        </span>
                      </div>
                      <div className="kv-item">
                        <span className="kv-label">Restarts</span>
                        <span className="kv-value tabular">{live.restartCount}</span>
                      </div>
                      <div className="kv-item" style={{ gridColumn: '1 / -1' }}>
                        <span className="kv-label">Last health check</span>
                        <span className="kv-value">
                          {live.lastHealthCheck
                            ? `${live.lastHealthCheck.healthy ? 'Healthy' : 'Unhealthy'} — ${live.lastHealthCheck.message}`
                            : 'Not checked yet'}
                        </span>
                      </div>
                      {live.adopted && (
                        <div className="kv-item" style={{ gridColumn: '1 / -1' }}>
                          <span className="badge badge-info">Adopted after supervisor restart</span>
                        </div>
                      )}
                    </div>
                  ) : processInfo?.latestRecord ? (
                    <p className="muted">
                      No live process running. Last recorded state: <strong>{processInfo.latestRecord.status}</strong>{' '}
                      ({formatRelativeTime(processInfo.latestRecord.updatedAt)}).
                    </p>
                  ) : (
                    <p className="muted">No process has been started for this application yet.</p>
                  )}
                </div>
              </section>

              {/* Releases */}
              <section className="panel" aria-labelledby="rel-heading">
                <div className="panel-header">
                  <h2 id="rel-heading" className="panel-title">
                    Releases
                  </h2>
                </div>
                <div className="panel-body-tight">
                  {releasesNote ? (
                    <p className="muted">{releasesNote}</p>
                  ) : releases.length === 0 ? (
                    <p className="muted">No immutable releases on disk yet.</p>
                  ) : (
                    <div className="form-stack" style={{ gap: 'var(--space-3)' }}>
                      {releases.map((rel, idx) => (
                        <div
                          key={rel.releaseId}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            paddingBottom: idx < releases.length - 1 ? 10 : 0,
                            borderBottom: idx < releases.length - 1 ? '1px solid var(--border)' : 'none',
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                              {rel.releaseId}
                            </div>
                            <div className="cell-sub">
                              {rel.isCurrent ? 'Current' : rel.existsOnDisk ? 'On disk' : 'Pruned'}
                              {rel.commitSha ? ` · ${shortSha(rel.commitSha)}` : ''}
                            </div>
                          </div>
                          {rel.isCurrent ? (
                            <span className="badge badge-ok">Live</span>
                          ) : rel.canRollback && rel.deploymentId && can('deployments:rollback') ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setRollbackTarget(rel)}
                            >
                              Roll back
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              {/* Danger Zone */}
              {can('apps:delete') && (
                <section className="panel" aria-labelledby="danger-heading">
                  <div className="panel-header">
                    <h2 id="danger-heading" className="panel-title">
                      Delete application
                    </h2>
                  </div>
                  <div className="panel-body form-stack" style={{ gap: 'var(--space-3)' }}>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Permanently deletes this application record and its deployment metadata.
                    </p>
                    <div>
                      <button
                        type="button"
                        className="btn btn-danger-outline btn-sm"
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        Delete application
                      </button>
                    </div>
                  </div>
                </section>
              )}
            </div>
          </div>
          </>
          )}

          <RepoPickerModal
            open={pickerOpen}
            credentials={gitCredentials}
            initialCredentialId={repoCredentialId || null}
            onClose={() => setPickerOpen(false)}
            onSelect={(selected, credId) => {
              setRepoUrl(selected.cloneUrl);
              setRepoBranch(selected.defaultBranch);
              setRepoCredentialId(credId);
            }}
          />

          <ConfirmDialog
            open={confirmDisconnectRepo}
            title="Disconnect repository"
            message="Remove the linked Git repository from this application? Existing releases stay intact, but new Git deploys will be blocked until another repository is connected."
            confirmLabel="Disconnect"
            danger
            busy={actionBusy === 'repo-delete'}
            onConfirm={() => void handleDisconnectRepo()}
            onCancel={() => setConfirmDisconnectRepo(false)}
          />

          <ConfirmDialog
            open={rollbackTarget !== null}
            title="Roll back release"
            message={
              rollbackTarget
                ? `Promote release "${rollbackTarget.releaseId}" back to live without rebuilding?`
                : ''
            }
            confirmLabel="Roll back"
            busy={actionBusy === 'rollback'}
            onConfirm={() => void handleRollback()}
            onCancel={() => setRollbackTarget(null)}
          />

          <ConfirmDialog
            open={confirmDelete}
            title="Delete application"
            message={`Delete "${app.name}" and its deployment history? This cannot be undone.`}
            confirmLabel="Delete application"
            danger
            busy={actionBusy === 'delete'}
            onConfirm={() => void handleDeleteApp()}
            onCancel={() => setConfirmDelete(false)}
          />
        </>
      ) : null}
    </>
  );
}
