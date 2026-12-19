import { AlertCircle, Info, TriangleAlert } from 'lucide-react';

export function ErrorBanner({
  message,
  tone = 'danger',
  onRetry,
  retryLabel = 'Retry',
}: {
  message: string;
  tone?: 'danger' | 'warn' | 'info';
  onRetry?: () => void;
  retryLabel?: string;
}) {
  const Icon = tone === 'danger' ? AlertCircle : tone === 'warn' ? TriangleAlert : Info;
  return (
    <div className={`banner banner-${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <div className="banner-content">
        <Icon size={16} aria-hidden="true" />
        <span>{message}</span>
      </div>
      {onRetry && (
        <button type="button" className="btn btn-sm" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}
