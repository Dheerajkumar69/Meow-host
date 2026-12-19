import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { slugify } from '../lib/format';
import type { EnvironmentName, Project } from '../lib/types';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';

export function ProjectFormModal({
  open,
  project,
  onClose,
  onSaved,
}: {
  open: boolean;
  project?: Project | null;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  const isEdit = Boolean(project);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [defaultEnvironment, setDefaultEnvironment] = useState<EnvironmentName>('production');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (project) {
      setName(project.name);
      setSlug(project.slug);
      setSlugEdited(true);
      setDescription(project.description ?? '');
      setDefaultEnvironment(project.defaultEnvironment);
    } else {
      setName('');
      setSlug('');
      setSlugEdited(false);
      setDescription('');
      setDefaultEnvironment('production');
    }
  }, [open, project]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    const trimmedSlug = slug.trim();
    if (!trimmedName) {
      setError('Enter a project name.');
      return;
    }
    if (!isEdit && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(trimmedSlug)) {
      setError('Slug must use lowercase letters, numbers, and hyphens only.');
      return;
    }

    setSubmitting(true);
    try {
      const desc = description.trim() === '' ? null : description.trim();
      const result = isEdit && project
        ? await api.updateProject(project.id, {
            name: trimmedName,
            description: desc,
            defaultEnvironment,
          })
        : await api.createProject({
            slug: trimmedSlug,
            name: trimmedName,
            description: desc,
            defaultEnvironment,
          });
      onSaved(result.project);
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
      title={isEdit ? 'Edit project' : 'Create project'}
      onClose={submitting ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" form="project-form" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Saving…' : isEdit ? 'Save project' : 'Create project'}
          </button>
        </>
      }
    >
      <form id="project-form" className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
        {error && <ErrorBanner message={error} />}

        <div className="field">
          <label htmlFor="proj-name" className="field-label">
            Project name
          </label>
          <input
            id="proj-name"
            className="input"
            value={name}
            onChange={(e) => {
              const val = e.target.value;
              setName(val);
              if (!isEdit && !slugEdited) {
                setSlug(slugify(val));
              }
            }}
            placeholder="Marketing site"
            maxLength={120}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="proj-slug" className="field-label">
            Slug
          </label>
          <input
            id="proj-slug"
            className="input mono"
            value={slug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value);
            }}
            placeholder="marketing-site"
            maxLength={63}
            disabled={isEdit}
            required
          />
          <span className="field-hint">
            {isEdit
              ? 'Slugs cannot be changed after creation.'
              : 'Lowercase letters, numbers, and hyphens only.'}
          </span>
        </div>

        <div className="field">
          <label htmlFor="proj-env" className="field-label">
            Default environment
          </label>
          <select
            id="proj-env"
            className="select"
            value={defaultEnvironment}
            onChange={(e) => setDefaultEnvironment(e.target.value as EnvironmentName)}
          >
            <option value="production">Production</option>
            <option value="preview">Preview</option>
            <option value="development">Development</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="proj-desc" className="field-label">
            Description (optional)
          </label>
          <textarea
            id="proj-desc"
            className="textarea"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Short note about what lives in this project"
            maxLength={1000}
          />
        </div>
      </form>
    </Modal>
  );
}
