import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { slugify } from '../lib/format';
import type { Application, AppType, Project, RestartPolicy } from '../lib/types';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';

export function CreateAppModal({
  open,
  projects,
  defaultProjectId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projects: readonly Project[];
  defaultProjectId?: string;
  onClose: () => void;
  onCreated: (app: Application) => void;
}) {
  const [projectId, setProjectId] = useState('');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [type, setType] = useState<AppType>('server');
  const [rootDirectory, setRootDirectory] = useState('.');
  const [installCommand, setInstallCommand] = useState('');
  const [buildCommand, setBuildCommand] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [outputDirectory, setOutputDirectory] = useState('');
  const [healthPath, setHealthPath] = useState('/health');
  const [restartPolicy, setRestartPolicy] = useState<RestartPolicy>('on_failure');
  const [maxRestarts, setMaxRestarts] = useState(5);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setProjectId(defaultProjectId ?? projects[0]?.id ?? '');
    setName('');
    setSlug('');
    setSlugEdited(false);
    setType('server');
    setRootDirectory('.');
    setInstallCommand('');
    setBuildCommand('');
    setStartCommand('');
    setOutputDirectory('');
    setHealthPath('/health');
    setRestartPolicy('on_failure');
    setMaxRestarts(5);
  }, [open, defaultProjectId, projects]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!projectId) {
      setError('Select a project first.');
      return;
    }
    const trimmedName = name.trim();
    const trimmedSlug = slug.trim();
    if (!trimmedName) {
      setError('Enter an application name.');
      return;
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(trimmedSlug)) {
      setError('Slug must use lowercase letters, numbers, and hyphens only.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await api.createApp({
        projectId,
        slug: trimmedSlug,
        name: trimmedName,
        type,
        rootDirectory: rootDirectory.trim() || '.',
        installCommand: installCommand.trim() || null,
        buildCommand: buildCommand.trim() || null,
        startCommand: type === 'static' ? null : startCommand.trim() || null,
        outputDirectory: type === 'static' ? outputDirectory.trim() || 'dist' : outputDirectory.trim() || null,
        restartPolicy,
        maxRestarts,
        healthCheck:
          type === 'server'
            ? { type: 'http', path: healthPath.trim() || '/' }
            : { type: 'process' },
      });
      onCreated(result.application);
      onClose();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Create application"
      onClose={submitting ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            form="create-app-form"
            className="btn btn-primary"
            disabled={submitting || projects.length === 0}
          >
            {submitting ? 'Creating…' : 'Create application'}
          </button>
        </>
      }
    >
      <form id="create-app-form" className="form-grid" onSubmit={(e) => void handleSubmit(e)}>
        {error && (
          <div className="field-full">
            <ErrorBanner message={error} />
          </div>
        )}

        <div className="field field-full">
          <label htmlFor="app-project" className="field-label">
            Project
          </label>
          <select
            id="app-project"
            className="select"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            required
          >
            {projects.length === 0 && <option value="">No projects yet</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.slug})
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="app-name" className="field-label">
            Application name
          </label>
          <input
            id="app-name"
            className="input"
            value={name}
            onChange={(e) => {
              const val = e.target.value;
              setName(val);
              if (!slugEdited) setSlug(slugify(val));
            }}
            placeholder="Web API"
            maxLength={120}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="app-slug" className="field-label">
            Slug
          </label>
          <input
            id="app-slug"
            className="input mono"
            value={slug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value);
            }}
            placeholder="web-api"
            maxLength={63}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="app-type" className="field-label">
            Runtime type
          </label>
          <select
            id="app-type"
            className="select"
            value={type}
            onChange={(e) => setType(e.target.value as AppType)}
          >
            <option value="server">Server (HTTP process)</option>
            <option value="static">Static site (served by ingress)</option>
            <option value="worker">Background worker</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="app-root" className="field-label">
            Root directory
          </label>
          <input
            id="app-root"
            className="input mono"
            value={rootDirectory}
            onChange={(e) => setRootDirectory(e.target.value)}
            placeholder="."
          />
        </div>

        <div className="field">
          <label htmlFor="app-install" className="field-label">
            Install command (optional)
          </label>
          <input
            id="app-install"
            className="input mono"
            value={installCommand}
            onChange={(e) => setInstallCommand(e.target.value)}
            placeholder="npm ci"
          />
        </div>

        <div className="field">
          <label htmlFor="app-build" className="field-label">
            Build command (optional)
          </label>
          <input
            id="app-build"
            className="input mono"
            value={buildCommand}
            onChange={(e) => setBuildCommand(e.target.value)}
            placeholder="npm run build"
          />
        </div>

        {type === 'static' ? (
          <div className="field field-full">
            <label htmlFor="app-output" className="field-label">
              Output directory
            </label>
            <input
              id="app-output"
              className="input mono"
              value={outputDirectory}
              onChange={(e) => setOutputDirectory(e.target.value)}
              placeholder="dist"
            />
          </div>
        ) : (
          <div className="field field-full">
            <label htmlFor="app-start" className="field-label">
              Start command (optional)
            </label>
            <input
              id="app-start"
              className="input mono"
              value={startCommand}
              onChange={(e) => setStartCommand(e.target.value)}
              placeholder="node dist/index.js"
            />
            <span className="field-hint">
              Leave blank to auto-detect on deploy. Avoid embedding secrets directly in commands.
            </span>
          </div>
        )}

        {type === 'server' && (
          <div className="field">
            <label htmlFor="app-health" className="field-label">
              HTTP health check path
            </label>
            <input
              id="app-health"
              className="input mono"
              value={healthPath}
              onChange={(e) => setHealthPath(e.target.value)}
              placeholder="/health"
            />
          </div>
        )}

        <div className="field">
          <label htmlFor="app-restart" className="field-label">
            Restart policy
          </label>
          <select
            id="app-restart"
            className="select"
            value={restartPolicy}
            onChange={(e) => setRestartPolicy(e.target.value as RestartPolicy)}
          >
            <option value="on_failure">On failure</option>
            <option value="always">Always</option>
            <option value="never">Never</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="app-max-restarts" className="field-label">
            Max restarts
          </label>
          <input
            id="app-max-restarts"
            type="number"
            min={0}
            max={50}
            className="input tabular"
            value={maxRestarts}
            onChange={(e) => setMaxRestarts(Number(e.target.value))}
          />
        </div>
      </form>
    </Modal>
  );
}
