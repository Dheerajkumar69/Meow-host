import { useState, type FormEvent } from 'react';
import { Moon, Rocket, Sun } from 'lucide-react';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { api } from '../lib/api';
import { ApiError, formatApiErrorMessage } from '../lib/api-error';
import { formatTimestamp } from '../lib/format';

export function LoginPage() {
  const { platformName, completeLogin } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [needsSecondFactor, setNeedsSecondFactor] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const result = await api.login({
        email: email.trim(),
        password,
        ...(needsSecondFactor && !useRecovery && totpCode.trim()
          ? { totpCode: totpCode.trim() }
          : {}),
        ...(needsSecondFactor && useRecovery && recoveryCode.trim()
          ? { recoveryCode: recoveryCode.trim() }
          : {}),
      });
      await completeLogin(result.user, result.csrfToken);
    } catch (err) {
      if (err instanceof ApiError && err.details?.totpRequired) {
        setNeedsSecondFactor(true);
        setError('Enter the 6-digit code from your authenticator app to finish signing in.');
      } else if (err instanceof ApiError && err.status === 429 && err.details?.lockedUntil) {
        setError(`Account locked until ${formatTimestamp(err.details.lockedUntil)}.`);
      } else {
        setError(formatApiErrorMessage(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="auth-page" id="main-content">
      <div className="auth-top-controls">
        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm"
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          onClick={toggleTheme}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>

      <div className="auth-card">
        <div className="auth-header">
          <div className="auth-brand">
            <span className="sidebar-brand-mark" aria-hidden="true">
              <Rocket size={15} strokeWidth={2.2} />
            </span>
            <span>{platformName}</span>
          </div>
          <h1 className="page-title">Sign in</h1>
          <p className="page-subtitle">
            Sign in with your account to manage projects, apps, and deployments.
          </p>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          {error && <ErrorBanner message={error} tone={needsSecondFactor && !totpCode && !recoveryCode ? 'info' : 'danger'} />}

          <div className="field">
            <label htmlFor="login-email" className="field-label">
              Email address
            </label>
            <input
              id="login-email"
              type="email"
              className="input"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="login-password" className="field-label">
              Password
            </label>
            <input
              id="login-password"
              type="password"
              className="input"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>

          {needsSecondFactor && (
            <div className="field">
              <label htmlFor="login-2fa" className="field-label">
                {useRecovery ? 'Recovery code' : 'Authenticator code'}
              </label>
              <input
                id="login-2fa"
                className="input mono"
                autoComplete="one-time-code"
                inputMode={useRecovery ? 'text' : 'numeric'}
                value={useRecovery ? recoveryCode : totpCode}
                onChange={(e) =>
                  useRecovery ? setRecoveryCode(e.target.value) : setTotpCode(e.target.value)
                }
                placeholder={useRecovery ? 'XXXX-XXXX' : '123456'}
                required
                autoFocus
              />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ alignSelf: 'flex-start', paddingLeft: 0 }}
                onClick={() => {
                  setUseRecovery((prev) => !prev);
                  setError(null);
                }}
              >
                {useRecovery ? 'Use authenticator code instead' : 'Use a recovery code'}
              </button>
            </div>
          )}

          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </main>
  );
}
