import { useCallback, useEffect, useState } from 'react';
import { Lock, Search } from 'lucide-react';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import type { GitCredentialMetadata, RemoteRepositorySummary } from '../lib/types';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';

export interface RepoPickerModalProps {
  open: boolean;
  credentials: GitCredentialMetadata[];
  initialCredentialId?: string | null;
  onClose: () => void;
  onSelect: (repo: RemoteRepositorySummary, credentialId: string) => void;
}

export function RepoPickerModal({
  open,
  credentials,
  initialCredentialId,
  onClose,
  onSelect,
}: RepoPickerModalProps) {
  const apiCreds = credentials.filter((c) => c.provider !== 'generic');
  const [credentialId, setCredentialId] = useState<string>('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<RemoteRepositorySummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const preferred =
      apiCreds.find((c) => c.id === initialCredentialId)?.id ?? apiCreds[0]?.id ?? '';
    setCredentialId(preferred);
    setSearch('');
    setPage(1);
    setError(null);
  }, [open, initialCredentialId]);

  const fetchRepos = useCallback(
    async (signal?: AbortSignal) => {
      if (!open || !credentialId) {
        setItems([]);
        setHasMore(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await api.listCredentialRepositories(
          credentialId,
          { search: search.trim() || undefined, page, perPage: 20 },
          signal,
        );
        setItems(res.items);
        setHasMore(res.hasMore);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setError(formatApiErrorMessage(err));
          setItems([]);
        }
      } finally {
        setLoading(false);
      }
    },
    [open, credentialId, search, page],
  );

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchRepos(controller.signal);
    }, search ? 200 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, fetchRepos, search]);

  return (
    <Modal open={open} title="Browse repositories" onClose={onClose}>
      <div className="form-stack">
        {apiCreds.length === 0 ? (
          <p className="muted">
            No GitHub, GitLab, or Bitbucket tokens saved yet. Add one under Settings → Git Providers first.
          </p>
        ) : (
          <>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="picker-cred" className="field-label">
                  Credential
                </label>
                <select
                  id="picker-cred"
                  className="input"
                  value={credentialId}
                  onChange={(e) => {
                    setCredentialId(e.target.value);
                    setPage(1);
                  }}
                >
                  {apiCreds.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} ({c.provider})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="picker-search" className="field-label">
                  Filter
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    id="picker-search"
                    className="input"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(1);
                    }}
                    placeholder="owner/repo or keyword"
                    style={{ paddingLeft: 32 }}
                  />
                  <Search
                    size={14}
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: 10,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--ink-subtle)',
                    }}
                  />
                </div>
              </div>
            </div>

            {error && <ErrorBanner message={error} onRetry={() => void fetchRepos()} />}

            {loading ? (
              <p className="muted">Fetching repositories…</p>
            ) : items.length === 0 ? (
              <p className="muted">No matching repositories found for this token.</p>
            ) : (
              <div className="table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Repository</th>
                      <th>Default branch</th>
                      <th className="table-actions">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((repo) => (
                      <tr key={repo.externalId}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                            <span className="mono">{repo.fullName}</span>
                            {repo.isPrivate && (
                              <Lock size={12} aria-label="Private repository" />
                            )}
                          </div>
                          {repo.description && (
                            <div className="cell-sub">{repo.description}</div>
                          )}
                        </td>
                        <td className="mono cell-sub">{repo.defaultBranch}</td>
                        <td className="table-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => {
                              onSelect(repo, credentialId);
                              onClose();
                            }}
                          >
                            Select
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <span className="cell-sub tabular">Page {page}</span>
              <div className="toolbar-group">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!hasMore || loading}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
