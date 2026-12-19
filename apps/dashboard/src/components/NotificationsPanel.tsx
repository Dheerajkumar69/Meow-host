import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bell, Plus, Send, Trash2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { NotificationProvider } from '../lib/types';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';

export function NotificationsPanel() {
  const { can } = useAuth();
  const { notify } = useToast();
  const canWrite = can('settings:write');

  const [items, setItems] = useState<NotificationProvider[]>([]);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<NotificationProvider['kind']>('webhook');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [selectedEvents, setSelectedEvents] = useState<string[]>(['deployment.failed', 'process.crashed', 'disk.threshold']);
  const [cooldown, setCooldown] = useState(300);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<NotificationProvider | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.listNotifications(signal);
      setItems(res.items);
      setEventTypes(res.eventTypes);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(formatApiErrorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const toggleEvent = (ev: string) => {
    setSelectedEvents((prev) =>
      prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev],
    );
  };

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (selectedEvents.length === 0) {
      setFormError('Select at least one alert event.');
      return;
    }
    setSaving(true);
    try {
      const config =
        kind === 'webhook'
          ? { url: url.trim(), ...(secret ? { secret } : {}) }
          : kind === 'discord'
            ? { webhookUrl: url.trim() }
            : kind === 'telegram'
              ? { botToken: botToken.trim(), chatId: chatId.trim() }
              : { note: 'smtp-deferred' };

      const res = await api.createNotification({
        name: name.trim(),
        kind,
        events: selectedEvents,
        cooldownSeconds: cooldown,
        config,
      });
      setItems((prev) => [res.provider, ...prev]);
      setAddOpen(false);
      setName('');
      setUrl('');
      setSecret('');
      setBotToken('');
      setChatId('');
      notify(`Added notification channel '${res.provider.name}'.`, 'ok');
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (provider: NotificationProvider) => {
    setBusyId(provider.id);
    try {
      const res = await api.testNotification(provider.id);
      if (res.sent) {
        notify(`Test alert delivered to '${provider.name}'.`, 'ok');
      } else {
        setError(res.error ?? res.skippedReason ?? 'Test alert failed.');
      }
      void load();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = async (provider: NotificationProvider) => {
    setBusyId(provider.id);
    try {
      const res = await api.updateNotification(provider.id, { enabled: !provider.enabled });
      setItems((prev) => prev.map((p) => (p.id === provider.id ? res.provider : p)));
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api.deleteNotification(deleteTarget.id);
      setItems((prev) => prev.filter((p) => p.id !== deleteTarget.id));
      setDeleteTarget(null);
      notify(`Deleted notification channel '${deleteTarget.name}'.`, 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="notif-heading">
      <div className="panel-header">
        <div>
          <h2 id="notif-heading" className="panel-title">
            Notification channels
          </h2>
          <p className="cell-sub" style={{ marginTop: 4 }}>
            Encrypted webhook, Discord, and Telegram alert channels with cooldown deduplication. Email SMTP is configuration-only in this build.
          </p>
        </div>
        {canWrite && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setAddOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            Add channel
          </button>
        )}
      </div>
      <div className="panel-body">
        {error && <ErrorBanner message={error} onRetry={() => void load()} />}
        {loading ? (
          <p className="muted">Loading channels…</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Bell size={20} />}
            title="No notification channels configured"
            text="Add a signed webhook, Discord webhook, or Telegram bot to receive alerts for failed deploys, crashes, disk thresholds, expiring certs, and failed jobs."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Channel</th>
                  <th>Events</th>
                  <th>Last status</th>
                  <th className="table-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td style={{ fontWeight: 500 }}>{item.name}</td>
                    <td>
                      <span className="badge badge-neutral">{item.kind}</span>
                    </td>
                    <td className="mono cell-sub">{item.events.join(', ')}</td>
                    <td>
                      {item.lastStatus ? (
                        <div>
                          <StatusBadge
                            tone={item.lastStatus === 'sent' ? 'ok' : 'danger'}
                            label={item.lastStatus}
                          />
                          {item.lastSentAt && (
                            <div className="cell-sub tabular">{formatRelativeTime(item.lastSentAt)}</div>
                          )}
                        </div>
                      ) : (
                        <span className="cell-sub">Never sent</span>
                      )}
                    </td>
                    <td className="table-actions">
                      {canWrite && (
                        <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                          <button type="button" className="btn btn-sm" disabled={busyId === item.id} onClick={() => void handleToggle(item)}>
                            {item.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button type="button" className="btn btn-sm" disabled={busyId === item.id} onClick={() => void handleTest(item)}>
                            <Send size={13} aria-hidden="true" />
                            Test
                          </button>
                          <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => setDeleteTarget(item)}>
                            <Trash2 size={13} aria-hidden="true" />
                            Delete
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal open={addOpen} title="Add notification channel" onClose={() => !saving && setAddOpen(false)}>
        <form className="form-stack" onSubmit={(e) => void handleAdd(e)}>
          {formError && <ErrorBanner message={formError} />}
          <div className="form-grid">
            <div className="field">
              <label htmlFor="ntf-name" className="field-label">Name</label>
              <input id="ntf-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="ntf-kind" className="field-label">Channel</label>
              <select id="ntf-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as NotificationProvider['kind'])} disabled={saving}>
                <option value="webhook">Webhook (HMAC-SHA256)</option>
                <option value="discord">Discord</option>
                <option value="telegram">Telegram</option>
                <option value="email">Email (deferred SMTP)</option>
              </select>
            </div>
            {(kind === 'webhook' || kind === 'discord') && (
              <div className="field field-full">
                <label htmlFor="ntf-url" className="field-label">Target URL</label>
                <input id="ntf-url" className="input mono" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://…" disabled={saving} />
              </div>
            )}
            {kind === 'webhook' && (
              <div className="field field-full">
                <label htmlFor="ntf-secret" className="field-label">HMAC signing secret (optional)</label>
                <input id="ntf-secret" type="password" className="input mono" value={secret} onChange={(e) => setSecret(e.target.value)} disabled={saving} />
              </div>
            )}
            {kind === 'telegram' && (
              <>
                <div className="field">
                  <label htmlFor="ntf-bot" className="field-label">Bot token</label>
                  <input id="ntf-bot" type="password" className="input mono" value={botToken} onChange={(e) => setBotToken(e.target.value)} required disabled={saving} />
                </div>
                <div className="field">
                  <label htmlFor="ntf-chat" className="field-label">Chat ID</label>
                  <input id="ntf-chat" className="input mono" value={chatId} onChange={(e) => setChatId(e.target.value)} required disabled={saving} />
                </div>
              </>
            )}
            <div className="field">
              <label htmlFor="ntf-cool" className="field-label">Cooldown (seconds)</label>
              <input id="ntf-cool" type="number" min={0} max={86400} className="input tabular" value={cooldown} onChange={(e) => setCooldown(Number(e.target.value))} disabled={saving} />
            </div>
            <div className="field field-full">
              <span className="field-label">Subscribed events</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-3)' }}>
                {eventTypes.map((ev) => (
                  <label key={ev} className="checkbox-row">
                    <input type="checkbox" checked={selectedEvents.includes(ev)} onChange={() => toggleEvent(ev)} />
                    <span className="mono">{ev}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-sm" onClick={() => setAddOpen(false)}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Saving…' : 'Save channel'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete notification channel"
        message={deleteTarget ? `Delete '${deleteTarget.name}'? Alerts will no longer be delivered to this channel.` : ''}
        confirmLabel="Delete channel"
        danger
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </section>
  );
}
