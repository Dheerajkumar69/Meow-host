import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ExternalLink,
  GitPullRequest,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Trash2,
  Webhook,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime, shortSha } from '../lib/format';
import type {
  GitProviderInfo,
  PreviewDeployment,
  Repository,
  WebhookEvent,
} from '../lib/types';
import { ConfirmDialog } from './ConfirmDialog';
import { CopyButton } from './CopyButton';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';

export interface AppGitAutomationPanelProps {
  appId: string;
  repository: Repository | null;
  onRepositoryUpdated: (next: Repository) => void;
}

const PREVIEW_TONE: Record<
  PreviewDeployment['status'],
  'ok' | 'warn' | 'danger' | 'neutral' | 'accent'
> = {
  building: 'accent',
  running: 'ok',
  failed: 'danger',
  stopped: 'neutral',
  cleaning_up: 'warn',
  closed: 'neutral',
};

const WEBHOOK_TONE: Record<
  WebhookEvent['status'],
  'ok' | 'warn' | 'danger' | 'neutral' | 'accent'
> = {
  received: 'accent',
  processed: 'ok',
  ignored: 'neutral',
  rejected: 'danger',
  failed: 'danger',
};

export function AppGitAutomationPanel({
  appId,
  repository,
  onRepositoryUpdated,
}: AppGitAutomationPanelProps) {
  const { can } = useAuth();
  const { notify } = useToast();
  const { subscribe } = useWs();

  const canWrite = can('apps:write');
  const canDeploy = can('deployments:create');
  const canCancel = can('deployments:cancel');

  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [previews, setPreviews] = useState<PreviewDeployment[]>([]);
  const [providers, setProviders] = useState<GitProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [cleanupTarget, setCleanupTarget] = useState<PreviewDeployment | null>(null);
  const [confirmRotateToken, setConfirmRotateToken] = useState(false);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const [evRes, prvRes, provRes] = await Promise.all([
          api.listAppWebhookEvents(appId, { page: 1, limit: 25 }, signal),
          api.listAppPreviews(appId, true, signal),
          api.listGitProviders(signal),
        ]);
        setEvents(evRes.items);
        setPreviews(prvRes.items);
        setProviders(provRes.items);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setError(formatApiErrorMessage(err));
        }
      } finally {
        setLoading(false);
      }
    },
    [appId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const unsubPreview = subscribe('preview.updated', { appId }, () => {
      void load();
    });
    const unsubWebhook = subscribe('webhook.received', { appId }, () => {
      void load();
    });
    return () => {
      unsubPreview();
      unsubWebhook();
    };
  }, [subscribe, appId, load]);

  const webhookUrl = repository
    ? `${window.location.origin}${repository.webhookPath}`
    : '';
  const providerInfo = repository
    ? providers.find((p) => p.provider === repository.provider) ?? null
    : null;

  const handleRotateSecret = async () => {
    setBusy('rotate-secret');
    setError(null);
    try {
      const res = await api.rotateWebhookSecret(appId);
      setRevealedSecret(res.webhookSecret);
      if (repository) {
        onRepositoryUpdated({ ...repository, hasWebhookSecret: true });
      }
      notify('Webhook signing secret rotated. Copy it now — it is shown only once.', 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleRotateToken = async () => {
    setBusy('rotate-token');
    setError(null);
    try {
      const res = await api.rotateWebhookToken(appId);
      if (repository) {
        onRepositoryUpdated({
          ...repository,
          webhookToken: res.webhookToken,
          webhookPath: res.webhookPath,
        });
      }
      setConfirmRotateToken(false);
      notify('Webhook URL rotated. Update the payload URL in your Git provider.', 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleRedeployPreview = async (preview: PreviewDeployment) => {
    setBusy(`redeploy-${preview.prNumber}`);
    setError(null);
    try {
      await api.redeployAppPreview(appId, preview.prNumber);
      notify(`Queued redeploy for PR #${preview.prNumber}.`, 'ok');
      void load();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCleanupPreview = async () => {
    if (!cleanupTarget) return;
    setBusy(`cleanup-${cleanupTarget.prNumber}`);
    setError(null);
    try {
      await api.cleanupAppPreview(appId, cleanupTarget.prNumber);
      notify(`Cleaned up preview for PR #${cleanupTarget.prNumber}.`, 'ok');
      setCleanupTarget(null);
      void load();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {/* Webhook configuration */}
      <section className="panel" aria-labelledby="webhook-setup-heading">
        <div className="panel-header">
          <h2 id="webhook-setup-heading" className="panel-title">
            Webhook endpoint
          </h2>
          {repository && (
            <StatusBadge
              tone={repository.hasWebhookSecret ? 'ok' : 'warn'}
              label={repository.hasWebhookSecret ? 'Secret configured' : 'Secret missing'}
            />
          )}
        </div>
        <div className="panel-body">
          {!repository ? (
            <EmptyState
              icon={<Webhook size={20} />}
              title="Connect a repository first"
              text="Save a Git repository in the General tab to get your unique signed webhook URL."
            />
          ) : (
            <div className="form-stack">
              <div className="field">
                <span className="field-label">Payload URL</span>
                <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
                  <input
                    className="input mono"
                    value={webhookUrl}
                    readOnly
                    aria-label="Webhook payload URL"
                  />
                  <CopyButton value={webhookUrl} label="Copy URL" />
                </div>
                <span className="field-hint">
                  Authenticated by opaque URL token + raw-body{' '}
                  {providerInfo?.webhookSetup.signatureHeader ?? 'HMAC-SHA256'} verification.
                  Duplicate delivery IDs and mismatched repository identities are rejected.
                </span>
              </div>

              {providerInfo && (
                <div className="field-hint">
                  Events: <span className="mono">{providerInfo.webhookSetup.recommendedEvents.join(', ')}</span>.{' '}
                  {providerInfo.webhookSetup.secretFormatNote}
                </div>
              )}

              {!repository.hasWebhookSecret && (
                <ErrorBanner message="Generate a webhook signing secret before registering this URL. Requests are rejected with 401 until a secret is set." />
              )}

              {canWrite && (
                <div className="toolbar-group">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy !== null}
                    onClick={() => void handleRotateSecret()}
                  >
                    <KeyRound size={14} aria-hidden="true" />
                    {busy === 'rotate-secret'
                      ? 'Generating…'
                      : repository.hasWebhookSecret
                        ? 'Rotate secret'
                        : 'Generate secret'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy !== null}
                    onClick={() => setConfirmRotateToken(true)}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    Rotate URL
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Pull request previews */}
      <section className="panel" aria-labelledby="previews-heading">
        <div className="panel-header">
          <div>
            <h2 id="previews-heading" className="panel-title">
              Pull request previews
            </h2>
            <p className="cell-sub" style={{ marginTop: 4 }}>
              Isolated releases using the preview environment. Fork pull requests are blocked from auto-building in shared-user mode.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        </div>
        <div className="panel-body">
          {loading ? (
            <p className="muted">Loading previews…</p>
          ) : previews.length === 0 ? (
            <EmptyState
              icon={<GitPullRequest size={20} />}
              title="No preview deployments"
              text={
                repository?.previewEnabled
                  ? 'Open or update a pull request on the connected repository to create an isolated preview.'
                  : 'Enable pull request previews in the General tab and configure a preview webhook to build previews automatically.'
              }
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>PR</th>
                    <th>Branch &amp; commit</th>
                    <th>Status</th>
                    <th>Routing</th>
                    <th>Updated</th>
                    <th className="table-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {previews.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                          {p.htmlUrl ? (
                            <a
                              href={p.htmlUrl}
                              target="_blank"
                              rel="noreferrer"
                              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                            >
                              #{p.prNumber}
                              <ExternalLink size={11} aria-hidden="true" />
                            </a>
                          ) : (
                            <span>#{p.prNumber}</span>
                          )}
                        </div>
                        {p.title && <div className="cell-sub">{p.title}</div>}
                      </td>
                      <td>
                        <div className="mono">{p.branch}</div>
                        {p.commitSha && (
                          <div className="mono cell-sub">{shortSha(p.commitSha)}</div>
                        )}
                      </td>
                      <td>
                        <StatusBadge tone={PREVIEW_TONE[p.status]} label={p.status} />
                        {p.lastError && <div className="cell-sub" style={{ color: 'var(--danger)' }}>{p.lastError}</div>}
                      </td>
                      <td>
                        {p.urlActive && p.url ? (
                          <a href={p.url} target="_blank" rel="noreferrer" className="mono">
                            {p.hostname}
                          </a>
                        ) : (
                          <span className="cell-sub">{p.routingNote}</span>
                        )}
                      </td>
                      <td className="tabular cell-sub">{formatRelativeTime(p.updatedAt)}</td>
                      <td className="table-actions">
                        <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                          {p.deploymentId && (
                            <Link
                              to={`/deployments/${p.deploymentId}`}
                              className="btn btn-sm"
                            >
                              Logs
                            </Link>
                          )}
                          {p.status !== 'closed' && canDeploy && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy !== null}
                              onClick={() => void handleRedeployPreview(p)}
                            >
                              Redeploy
                            </button>
                          )}
                          {p.status !== 'closed' && canCancel && (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-sm"
                              disabled={busy !== null}
                              onClick={() => setCleanupTarget(p)}
                              aria-label={`Clean up PR #${p.prNumber}`}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              Clean up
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

      {/* Recent webhook deliveries */}
      <section className="panel" aria-labelledby="webhook-events-heading">
        <div className="panel-header">
          <h2 id="webhook-events-heading" className="panel-title">
            Recent webhook deliveries
          </h2>
        </div>
        <div className="panel-body">
          {loading ? (
            <p className="muted">Loading deliveries…</p>
          ) : events.length === 0 ? (
            <EmptyState
              icon={<Webhook size={20} />}
              title="No webhook deliveries yet"
              text="Send a ping or push event from your Git provider to verify signature validation and push-to-deploy."
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Status</th>
                    <th>Signature</th>
                    <th>Delivery ID</th>
                    <th>Details</th>
                    <th>Received</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((ev) => (
                    <tr key={ev.id}>
                      <td className="mono">{ev.eventType}</td>
                      <td>
                        <StatusBadge tone={WEBHOOK_TONE[ev.status]} label={ev.status} />
                      </td>
                      <td>
                        <StatusBadge
                          tone={ev.signatureValid ? 'ok' : 'danger'}
                          label={ev.signatureValid ? 'Valid' : 'Invalid'}
                        />
                      </td>
                      <td className="mono cell-sub" title={ev.deliveryId}>
                        {ev.deliveryId.slice(0, 14)}
                      </td>
                      <td className="cell-sub">{ev.errorMessage ?? '—'}</td>
                      <td className="tabular cell-sub">{formatRelativeTime(ev.receivedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <Modal
        open={revealedSecret !== null}
        title="Webhook signing secret"
        onClose={() => setRevealedSecret(null)}
      >
        <div className="form-stack">
          <p className="muted">
            Copy this secret and paste it into your Git provider webhook settings now. It is encrypted at rest and will not be shown again.
          </p>
          <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
            <input
              className="input mono"
              value={revealedSecret ?? ''}
              readOnly
              aria-label="Generated webhook secret"
            />
            {revealedSecret && <CopyButton value={revealedSecret} label="Copy secret" />}
          </div>
          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setRevealedSecret(null)}
            >
              Done
            </button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmRotateToken}
        title="Rotate webhook URL"
        message="Generate a new opaque webhook URL token? The current URL stops accepting deliveries immediately until updated in your Git provider."
        confirmLabel="Rotate URL"
        busy={busy === 'rotate-token'}
        onCancel={() => setConfirmRotateToken(false)}
        onConfirm={() => void handleRotateToken()}
      />

      <ConfirmDialog
        open={cleanupTarget !== null}
        title="Clean up preview deployment"
        message={
          cleanupTarget
            ? `Stop and remove the preview for PR #${cleanupTarget.prNumber}? Its preview port, domain, and release files will be deleted. Production is unaffected.`
            : ''
        }
        confirmLabel="Clean up preview"
        danger
        busy={cleanupTarget !== null && busy === `cleanup-${cleanupTarget.prNumber}`}
        onCancel={() => setCleanupTarget(null)}
        onConfirm={() => void handleCleanupPreview()}
      />
    </div>
  );
}
