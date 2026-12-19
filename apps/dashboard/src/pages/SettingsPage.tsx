import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { KeyRound, Plus, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import { BackupsPanel } from '../components/BackupsPanel';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { ErrorBanner } from '../components/ErrorBanner';
import { GitCredentialsPanel } from '../components/GitCredentialsPanel';
import { Modal } from '../components/Modal';
import { NotificationsPanel } from '../components/NotificationsPanel';
import { CapabilityBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime, formatTimestamp } from '../lib/format';
import type {
  PlatformSettingItem,
  PublicUser,
  SessionRecord,
  StartupPersistenceReport,
  TotpSetupResponse,
  UserRole,
} from '../lib/types';

export function SettingsPage() {
  const { user, can, refreshAuth } = useAuth();
  const { notify } = useToast();

  const canSettingsRead = can('settings:read');
  const canSettingsWrite = can('settings:write');
  const canUsersRead = can('users:read');
  const canUsersWrite = can('users:write');

  const [activeTab, setActiveTab] = useState<'account' | 'git' | 'notifications' | 'backups' | 'platform' | 'users'>('account');

  // Password form
  const [curPass, setCurPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [passBusy, setPassBusy] = useState(false);
  const [passError, setPassError] = useState<string | null>(null);

  // TOTP 2FA state
  const [totpPass, setTotpPass] = useState('');
  const [totpSetup, setTotpSetup] = useState<TotpSetupResponse | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpDisableCode, setTotpDisableCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [totpError, setTotpError] = useState<string | null>(null);

  // Sessions & API tokens
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [tokenLabel, setTokenLabel] = useState('');
  const [tokenDays, setTokenDays] = useState(90);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // Startup & platform settings
  const [startup, setStartup] = useState<StartupPersistenceReport | null>(null);
  const [settings, setSettings] = useState<PlatformSettingItem[]>([]);
  const [settingKey, setSettingKey] = useState('');
  const [settingValue, setSettingValue] = useState('');
  const [settingEncrypted, setSettingEncrypted] = useState(false);
  const [settingBusy, setSettingBusy] = useState(false);
  const [settingError, setSettingError] = useState<string | null>(null);
  const [deletingSettingKey, setDeletingSettingKey] = useState<string | null>(null);

  // Users
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [uEmail, setUEmail] = useState('');
  const [uName, setUName] = useState('');
  const [uPass, setUPass] = useState('');
  const [uRole, setURole] = useState<UserRole>('developer');
  const [uBusy, setUBusy] = useState(false);
  const [uFormError, setUFormError] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    try {
      const res = await api.listSessions();
      setSessions(res.items);
    } catch (err) {
      setSessionError(formatApiErrorMessage(err));
    }
  }, []);

  const loadPlatform = useCallback(async () => {
    if (!canSettingsRead) return;
    setSettingError(null);
    try {
      const [st, s] = await Promise.all([
        api.getStartupCapabilities(),
        api.listSettings(),
      ]);
      setStartup(st);
      setSettings(s.items);
    } catch (err) {
      setSettingError(formatApiErrorMessage(err));
    }
  }, [canSettingsRead]);

  const loadUsers = useCallback(async () => {
    if (!canUsersRead) return;
    setUsersError(null);
    try {
      const res = await api.listUsers();
      setUsers(res.items);
    } catch (err) {
      setUsersError(formatApiErrorMessage(err));
    }
  }, [canUsersRead]);

  useEffect(() => {
    void loadSessions();
    if (canSettingsRead) void loadPlatform();
    if (canUsersRead) void loadUsers();
  }, [loadSessions, loadPlatform, loadUsers, canSettingsRead, canUsersRead]);

  const handlePasswordChange = async (event: FormEvent) => {
    event.preventDefault();
    setPassError(null);
    if (newPass.length < 10) {
      setPassError('New password must be at least 10 characters.');
      return;
    }
    setPassBusy(true);
    try {
      const res = await api.changePassword({
        currentPassword: curPass,
        newPassword: newPass,
        revokeOtherSessions: revokeOthers,
      });
      setCurPass('');
      setNewPass('');
      notify(
        `Password updated${res.revokedOtherSessions > 0 ? ` (${res.revokedOtherSessions} other session(s) revoked)` : ''}.`,
        'ok',
      );
      await loadSessions();
    } catch (err) {
      setPassError(formatApiErrorMessage(err));
    } finally {
      setPassBusy(false);
    }
  };

  const handleTotpStart = async (event: FormEvent) => {
    event.preventDefault();
    setTotpError(null);
    setTotpBusy(true);
    try {
      const res = await api.setupTotp(totpPass);
      setTotpSetup(res);
      setTotpPass('');
    } catch (err) {
      setTotpError(formatApiErrorMessage(err));
    } finally {
      setTotpBusy(false);
    }
  };

  const handleTotpVerify = async (event: FormEvent) => {
    event.preventDefault();
    setTotpError(null);
    setTotpBusy(true);
    try {
      await api.verifyTotp(totpCode.trim());
      setTotpSetup(null);
      setTotpCode('');
      notify('Two-factor authentication enabled.', 'ok');
      await refreshAuth();
    } catch (err) {
      setTotpError(formatApiErrorMessage(err));
    } finally {
      setTotpBusy(false);
    }
  };

  const handleTotpDisable = async (event: FormEvent) => {
    event.preventDefault();
    setTotpError(null);
    setTotpBusy(true);
    try {
      await api.disableTotp({
        currentPassword: totpPass,
        totpCode: totpDisableCode.trim(),
      });
      setTotpPass('');
      setTotpDisableCode('');
      notify('Two-factor authentication disabled.', 'ok');
      await refreshAuth();
    } catch (err) {
      setTotpError(formatApiErrorMessage(err));
    } finally {
      setTotpBusy(false);
    }
  };

  const handleCreateToken = async (event: FormEvent) => {
    event.preventDefault();
    setSessionError(null);
    setTokenBusy(true);
    try {
      const res = await api.createApiToken({
        label: tokenLabel.trim(),
        expiresInDays: tokenDays,
      });
      setNewToken(res.token);
      setTokenLabel('');
      notify(`Created API token '${res.session.label ?? 'token'}'.`, 'ok');
      await loadSessions();
    } catch (err) {
      setSessionError(formatApiErrorMessage(err));
    } finally {
      setTokenBusy(false);
    }
  };

  const handleRevokeSession = async (id: string) => {
    try {
      await api.revokeSession(id);
      notify('Session/token revoked.', 'ok');
      await loadSessions();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleSaveSetting = async (event: FormEvent) => {
    event.preventDefault();
    setSettingError(null);
    setSettingBusy(true);
    try {
      let parsedValue: unknown = settingValue;
      try {
        parsedValue = JSON.parse(settingValue);
      } catch {
        parsedValue = settingValue;
      }
      await api.setSetting(settingKey.trim(), {
        value: parsedValue,
        encrypted: settingEncrypted,
      });
      setSettingKey('');
      setSettingValue('');
      setSettingEncrypted(false);
      notify('Setting saved.', 'ok');
      await loadPlatform();
    } catch (err) {
      setSettingError(formatApiErrorMessage(err));
    } finally {
      setSettingBusy(false);
    }
  };

  const handleDeleteSetting = async () => {
    if (!deletingSettingKey) return;
    try {
      await api.deleteSetting(deletingSettingKey);
      notify(`Deleted setting '${deletingSettingKey}'.`, 'ok');
      setDeletingSettingKey(null);
      await loadPlatform();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleCreateUser = async (event: FormEvent) => {
    event.preventDefault();
    setUFormError(null);
    setUBusy(true);
    try {
      await api.createUser({
        email: uEmail.trim(),
        displayName: uName.trim(),
        password: uPass,
        role: uRole,
      });
      setCreateUserOpen(false);
      setUEmail('');
      setUName('');
      setUPass('');
      setURole('developer');
      notify('User account created.', 'ok');
      await loadUsers();
    } catch (err) {
      setUFormError(formatApiErrorMessage(err));
    } finally {
      setUBusy(false);
    }
  };

  const handleToggleUserDisabled = async (target: PublicUser) => {
    try {
      await api.updateUser(target.id, { disabled: target.disabledAt === null });
      notify(
        target.disabledAt === null ? `Disabled ${target.email}.` : `Re-enabled ${target.email}.`,
        'ok',
      );
      await loadUsers();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleChangeUserRole = async (target: PublicUser, role: UserRole) => {
    try {
      await api.updateUser(target.id, { role });
      notify(`Updated ${target.email} to ${role}.`, 'ok');
      await loadUsers();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">
            Account security, API tokens, startup persistence, platform settings, and users.
          </p>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="Settings sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'account'}
          className="tab"
          onClick={() => setActiveTab('account')}
        >
          Account & security
        </button>
        {can('apps:read') && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'git'}
            className="tab"
            onClick={() => setActiveTab('git')}
          >
            Git Providers
          </button>
        )}
        {canSettingsRead && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'notifications'}
            className="tab"
            onClick={() => setActiveTab('notifications')}
          >
            Notifications
          </button>
        )}
        {canSettingsRead && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'backups'}
            className="tab"
            onClick={() => setActiveTab('backups')}
          >
            Backups & Updates
          </button>
        )}
        {canSettingsRead && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'platform'}
            className="tab"
            onClick={() => setActiveTab('platform')}
          >
            Startup & platform
          </button>
        )}
        {canUsersRead && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'users'}
            className="tab"
            onClick={() => setActiveTab('users')}
          >
            Users
          </button>
        )}
      </div>

      {activeTab === 'git' && <GitCredentialsPanel />}

      {activeTab === 'notifications' && <NotificationsPanel />}

      {activeTab === 'backups' && <BackupsPanel />}

      {activeTab === 'account' && (
        <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
          <div className="grid-2" style={{ alignItems: 'start' }}>
            {/* Change Password */}
            <section className="panel" aria-labelledby="pw-heading">
              <div className="panel-header">
                <h2 id="pw-heading" className="panel-title">
                  Change password
                </h2>
              </div>
              <div className="panel-body">
                <form className="form-stack" onSubmit={(e) => void handlePasswordChange(e)}>
                  {passError && <ErrorBanner message={passError} />}
                  <div className="field">
                    <label htmlFor="cur-pw" className="field-label">
                      Current password
                    </label>
                    <input
                      id="cur-pw"
                      type="password"
                      className="input"
                      autoComplete="current-password"
                      value={curPass}
                      onChange={(e) => setCurPass(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="new-pw" className="field-label">
                      New password
                    </label>
                    <input
                      id="new-pw"
                      type="password"
                      className="input"
                      autoComplete="new-password"
                      value={newPass}
                      onChange={(e) => setNewPass(e.target.value)}
                      minLength={10}
                      required
                    />
                  </div>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={revokeOthers}
                      onChange={(e) => setRevokeOthers(e.target.checked)}
                    />
                    <span>Sign out other sessions</span>
                  </label>
                  <div>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={passBusy}>
                      {passBusy ? 'Updating…' : 'Update password'}
                    </button>
                  </div>
                </form>
              </div>
            </section>

            {/* TOTP 2FA */}
            <section className="panel" aria-labelledby="totp-heading">
              <div className="panel-header">
                <h2 id="totp-heading" className="panel-title">
                  Two-factor authentication
                </h2>
                <StatusBadge
                  tone={user?.totpEnabled ? 'ok' : 'neutral'}
                  label={user?.totpEnabled ? 'Enabled' : 'Disabled'}
                />
              </div>
              <div className="panel-body form-stack">
                {totpError && <ErrorBanner message={totpError} />}
                {user?.totpEnabled ? (
                  <form className="form-stack" onSubmit={(e) => void handleTotpDisable(e)}>
                    <div className="field">
                      <label htmlFor="totp-dis-pw" className="field-label">
                        Current password
                      </label>
                      <input
                        id="totp-dis-pw"
                        type="password"
                        className="input"
                        value={totpPass}
                        onChange={(e) => setTotpPass(e.target.value)}
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="totp-dis-code" className="field-label">
                        Authenticator code
                      </label>
                      <input
                        id="totp-dis-code"
                        className="input mono"
                        value={totpDisableCode}
                        onChange={(e) => setTotpDisableCode(e.target.value)}
                        placeholder="123456"
                        required
                      />
                    </div>
                    <div>
                      <button type="submit" className="btn btn-danger-outline btn-sm" disabled={totpBusy}>
                        Disable 2FA
                      </button>
                    </div>
                  </form>
                ) : totpSetup ? (
                  <form className="form-stack" onSubmit={(e) => void handleTotpVerify(e)}>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Save your recovery codes now — they are only shown once. Add the secret key to your authenticator app and enter a 6-digit code to finish.
                    </p>
                    <div className="inline-code-row">
                      <span className="inline-code-pill">{totpSetup.secret}</span>
                      <CopyButton value={totpSetup.secret} label="Copy secret" />
                    </div>
                    <div className="recovery-grid">
                      {totpSetup.recoveryCodes.map((code) => (
                        <span key={code}>{code}</span>
                      ))}
                    </div>
                    <CopyButton value={totpSetup.recoveryCodes.join('\n')} label="Copy recovery codes" />
                    <div className="field">
                      <label htmlFor="totp-confirm-code" className="field-label">
                        Verification code
                      </label>
                      <input
                        id="totp-confirm-code"
                        className="input mono"
                        inputMode="numeric"
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value)}
                        placeholder="123456"
                        required
                      />
                    </div>
                    <div>
                      <button type="submit" className="btn btn-primary btn-sm" disabled={totpBusy}>
                        <ShieldCheck size={14} aria-hidden="true" />
                        Confirm and enable 2FA
                      </button>
                    </div>
                  </form>
                ) : (
                  <form className="form-stack" onSubmit={(e) => void handleTotpStart(e)}>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Protect your account with a TOTP authenticator app and one-time recovery codes.
                    </p>
                    <div className="field">
                      <label htmlFor="totp-pw" className="field-label">
                        Confirm current password
                      </label>
                      <input
                        id="totp-pw"
                        type="password"
                        className="input"
                        value={totpPass}
                        onChange={(e) => setTotpPass(e.target.value)}
                        required
                      />
                    </div>
                    <div>
                      <button type="submit" className="btn btn-primary btn-sm" disabled={totpBusy}>
                        Set up 2FA
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </section>
          </div>

          {/* Sessions & API tokens */}
          <section className="panel" aria-labelledby="sessions-heading">
            <div className="panel-header">
              <h2 id="sessions-heading" className="panel-title">
                API tokens and active sessions
              </h2>
            </div>
            <div className="panel-body form-stack">
              {sessionError && <ErrorBanner message={sessionError} />}

              {newToken && (
                <div className="banner banner-warn" style={{ flexDirection: 'column', gap: 8 }}>
                  <span>
                    Copy this API token now. It is stored hashed and will never be shown again:
                  </span>
                  <div className="inline-code-row">
                    <span className="inline-code-pill">{newToken}</span>
                    <CopyButton value={newToken} label="Copy token" />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setNewToken(null)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              <form className="toolbar" onSubmit={(e) => void handleCreateToken(e)}>
                <div className="toolbar-group">
                  <input
                    className="input"
                    style={{ width: 220, height: 34, minHeight: 34, fontSize: 13 }}
                    aria-label="API token label"
                    placeholder="Token label (e.g. CI deploy)"
                    value={tokenLabel}
                    onChange={(e) => setTokenLabel(e.target.value)}
                    required
                  />
                  <input
                    type="number"
                    min={1}
                    max={365}
                    className="input tabular"
                    style={{ width: 100, height: 34, minHeight: 34, fontSize: 13 }}
                    aria-label="Token expiry in days"
                    value={tokenDays}
                    onChange={(e) => setTokenDays(Number(e.target.value))}
                  />
                  <span className="cell-sub">days</span>
                </div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={tokenBusy}>
                  <KeyRound size={14} aria-hidden="true" />
                  {tokenBusy ? 'Creating…' : 'Create API token'}
                </button>
              </form>

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Label</th>
                      <th>Kind</th>
                      <th>Expires</th>
                      <th>Last used</th>
                      <th style={{ width: 70 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <span className="cell-primary">{s.label ?? 'Browser session'}</span>
                          {s.ipAddress && <div className="cell-sub mono">{s.ipAddress}</div>}
                        </td>
                        <td>
                          <span className={`badge ${s.kind === 'api_token' ? 'badge-accent' : 'badge-neutral'}`}>
                            {s.kind === 'api_token' ? 'API token' : 'Session'}
                          </span>
                        </td>
                        <td className="tabular muted">{formatTimestamp(s.expiresAt)}</td>
                        <td className="tabular muted">{formatRelativeTime(s.lastUsedAt)}</td>
                        <td>
                          {s.revokedAt ? (
                            <span className="cell-sub">Revoked</span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label={`Revoke ${s.label ?? s.id}`}
                              onClick={() => void handleRevokeSession(s.id)}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </div>
      )}

      {activeTab === 'platform' && canSettingsRead && (
        <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
          {settingError && <ErrorBanner message={settingError} onRetry={() => void loadPlatform()} />}

          {startup && (
            <section className="panel" aria-labelledby="startup-heading">
              <div className="panel-header">
                <h2 id="startup-heading" className="panel-title">
                  Startup persistence (read-only probe)
                </h2>
                <span className="badge badge-neutral mono">recommended: {startup.recommendedMode}</span>
              </div>
              <div className="metrics-strip" style={{ border: 'none', borderRadius: 0, boxShadow: 'none', borderBottom: '1px solid var(--border)' }}>
                <div className="metric-cell">
                  <span className="metric-label">Survive SSH disconnect</span>
                  <span className="metric-value" style={{ fontSize: 16 }}>
                    {startup.canSurviveSshDisconnect ? 'Yes' : 'No'}
                  </span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">Survive dashboard restart</span>
                  <span className="metric-value" style={{ fontSize: 16 }}>
                    {startup.canSurviveDashboardRestart ? 'Yes' : 'No'}
                  </span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">Recover after reboot</span>
                  <span className="metric-value" style={{ fontSize: 16 }}>
                    {startup.canRecoverAfterReboot ? 'Yes' : 'Blocked'}
                  </span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">systemd linger</span>
                  <span className="metric-value" style={{ fontSize: 16 }}>
                    {startup.lingerEnabled === null ? 'Unknown' : startup.lingerEnabled ? 'Enabled' : 'Disabled'}
                  </span>
                </div>
              </div>
              <div className="cap-list" role="table" aria-label="Startup persistence adapters">
                {startup.adapters.map((adapter) => (
                  <div key={adapter.mode} className="cap-row" role="row">
                    <span className="mono cell-primary" role="cell">{adapter.mode}</span>
                    <span role="cell">
                      <CapabilityBadge status={adapter.status} />
                    </span>
                    <span className="muted cap-row-detail" role="cell">
                      {adapter.details}
                      {adapter.adminInstructions ? ` ${adapter.adminInstructions}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="panel" aria-labelledby="plat-settings-heading">
            <div className="panel-header">
              <h2 id="plat-settings-heading" className="panel-title">
                Platform settings
              </h2>
            </div>
            <div className="panel-body form-stack">
              {canSettingsWrite && (
                <form className="form-grid" onSubmit={(e) => void handleSaveSetting(e)}>
                  <div className="field">
                    <label htmlFor="set-key" className="field-label">
                      Key
                    </label>
                    <input
                      id="set-key"
                      className="input mono"
                      value={settingKey}
                      onChange={(e) => setSettingKey(e.target.value)}
                      placeholder="ui.notice"
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="set-val" className="field-label">
                      Value (string or JSON)
                    </label>
                    <input
                      id="set-val"
                      type={settingEncrypted ? 'password' : 'text'}
                      className="input mono"
                      value={settingValue}
                      onChange={(e) => setSettingValue(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field-full toolbar">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={settingEncrypted}
                        onChange={(e) => setSettingEncrypted(e.target.checked)}
                      />
                      <span>Encrypt value at rest (redacted on read)</span>
                    </label>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={settingBusy}>
                      <Plus size={14} aria-hidden="true" />
                      Save setting
                    </button>
                  </div>
                </form>
              )}

              {settings.length === 0 ? (
                <p className="muted">No custom platform settings saved yet.</p>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Key</th>
                        <th>Value</th>
                        <th>Updated</th>
                        {canSettingsWrite && <th style={{ width: 64 }} />}
                      </tr>
                    </thead>
                    <tbody>
                      {settings.map((item) => (
                        <tr key={item.key}>
                          <td className="mono cell-primary">{item.key}</td>
                          <td className="mono muted">
                            {item.valueRedacted
                              ? 'Redacted (encrypted at rest)'
                              : JSON.stringify(item.value)}
                          </td>
                          <td className="tabular muted">{formatRelativeTime(item.updatedAt)}</td>
                          {canSettingsWrite && (
                            <td>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon btn-sm"
                                aria-label={`Delete setting ${item.key}`}
                                onClick={() => setDeletingSettingKey(item.key)}
                              >
                                <Trash2 size={14} />
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'users' && canUsersRead && (
        <section className="panel" aria-labelledby="users-heading">
          <div className="panel-header">
            <h2 id="users-heading" className="panel-title">
              Users
            </h2>
            {canUsersWrite && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setUFormError(null);
                  setCreateUserOpen(true);
                }}
              >
                <UserPlus size={14} aria-hidden="true" />
                Create user
              </button>
            )}
          </div>
          {usersError && (
            <div className="panel-body-tight">
              <ErrorBanner message={usersError} onRetry={() => void loadUsers()} />
            </div>
          )}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>2FA</th>
                  <th>Status</th>
                  <th>Last login</th>
                  {canUsersWrite && <th style={{ width: 110 }} />}
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="cell-primary">{u.displayName}</div>
                      <div className="cell-sub mono">{u.email}</div>
                    </td>
                    <td>
                      {canUsersWrite ? (
                        <select
                          className="select"
                          style={{ height: 30, minHeight: 30, fontSize: 12, width: 120 }}
                          aria-label={`Role for ${u.email}`}
                          value={u.role}
                          onChange={(e) => void handleChangeUserRole(u, e.target.value as UserRole)}
                        >
                          <option value="read_only">read_only</option>
                          <option value="developer">developer</option>
                          <option value="admin">admin</option>
                          {(user?.role === 'owner' || u.role === 'owner') && (
                            <option value="owner">owner</option>
                          )}
                        </select>
                      ) : (
                        <span className="badge badge-neutral">{u.role}</span>
                      )}
                    </td>
                    <td>
                      <StatusBadge
                        tone={u.totpEnabled ? 'ok' : 'neutral'}
                        label={u.totpEnabled ? 'On' : 'Off'}
                      />
                    </td>
                    <td>
                      <StatusBadge
                        tone={u.disabledAt ? 'danger' : 'ok'}
                        label={u.disabledAt ? 'Disabled' : 'Active'}
                      />
                    </td>
                    <td className="tabular muted">{formatRelativeTime(u.lastLoginAt)}</td>
                    {canUsersWrite && (
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleToggleUserDisabled(u)}
                        >
                          {u.disabledAt ? 'Enable' : 'Disable'}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="table-footer">
            <span>Changing a user's role or disabling them revokes all of their active sessions. The last active owner cannot be disabled or demoted.</span>
          </div>
        </section>
      )}

      <Modal
        open={createUserOpen}
        title="Create user"
        onClose={uBusy ? () => {} : () => setCreateUserOpen(false)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateUserOpen(false)} disabled={uBusy}>
              Cancel
            </button>
            <button type="submit" form="create-user-form" className="btn btn-primary" disabled={uBusy}>
              {uBusy ? 'Creating…' : 'Create user'}
            </button>
          </>
        }
      >
        <form id="create-user-form" className="form-stack" onSubmit={(e) => void handleCreateUser(e)}>
          {uFormError && <ErrorBanner message={uFormError} />}
          <div className="field">
            <label htmlFor="u-name" className="field-label">
              Display name
            </label>
            <input
              id="u-name"
              className="input"
              value={uName}
              onChange={(e) => setUName(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="u-email" className="field-label">
              Email address
            </label>
            <input
              id="u-email"
              type="email"
              className="input"
              value={uEmail}
              onChange={(e) => setUEmail(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="u-pass" className="field-label">
              Initial password
            </label>
            <input
              id="u-pass"
              type="password"
              className="input"
              minLength={10}
              value={uPass}
              onChange={(e) => setUPass(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="u-role" className="field-label">
              Role
            </label>
            <select
              id="u-role"
              className="select"
              value={uRole}
              onChange={(e) => setURole(e.target.value as UserRole)}
            >
              <option value="read_only">read_only</option>
              <option value="developer">developer</option>
              <option value="admin">admin</option>
              {user?.role === 'owner' && <option value="owner">owner</option>}
            </select>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deletingSettingKey !== null}
        title="Delete platform setting"
        message={deletingSettingKey ? `Delete setting '${deletingSettingKey}'?` : ''}
        confirmLabel="Delete setting"
        danger
        onConfirm={() => void handleDeleteSetting()}
        onCancel={() => setDeletingSettingKey(null)}
      />
    </>
  );
}
