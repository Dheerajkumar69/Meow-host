import { useState, type FormEvent } from 'react';
import { Moon, Rocket, Sun } from 'lucide-react';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';

export function SetupPage() {
  const { platformName, setupTokenRequired, completeLogin } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (password.length < 10) {
      setError('Password must be at least 10 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (setupTokenRequired && setupToken.trim() === '') {
      setError('Enter the setup token created on the server.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await api.setupOwner({
        displayName: displayName.trim(),
        email: email.trim(),
        password,
        ...(setupToken.trim() !== '' ? { setupToken: setupToken.trim() } : {}),
      });
      await completeLogin(result.user, result.csrfToken);
    } catch (err) {
      setError(formatApiErrorMessage(err));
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
          <h1 className="page-title">Create owner account</h1>
          <p className="page-subtitle">
            This runs once on a new installation. Once created, initial setup is permanently locked.
          </p>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          {error && <ErrorBanner message={error} />}

          <div className="field">
            <label htmlFor="setup-name" className="field-label">
              Your name
            </label>
            <input
              id="setup-name"
              className="input"
              autoComplete="name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Alex Rivera"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="setup-email" className="field-label">
              Email address
            </label>
            <input
              id="setup-email"
              type="email"
              className="input"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="alex@example.com"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="setup-password" className="field-label">
              Password
            </label>
            <input
              id="setup-password"
              type="password"
              className="input"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={10}
              required
            />
            <span className="field-hint">Use at least 10 characters.</span>
          </div>

          <div className="field">
            <label htmlFor="setup-confirm" className="field-label">
              Confirm password
            </label>
            <input
              id="setup-confirm"
              type="password"
              className="input"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              minLength={10}
              required
            />
          </div>

          {setupTokenRequired && (
            <div className="field">
              <label htmlFor="setup-token" className="field-label">
                Setup token
              </label>
              <input
                id="setup-token"
                className="input mono"
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
                placeholder="Paste setup token from server file"
                required
              />
              <span className="field-hint">
                Required by the server before creating the initial owner account.
              </span>
            </div>
          )}

          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Creating account…' : 'Create owner account'}
          </button>
        </form>
      </div>
    </main>
  );
}
