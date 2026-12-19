import { ACTIVE_DEPLOYMENT_STATES, type AppStatus, type DeploymentState } from './types.js';

export type StatusTone = 'ok' | 'warn' | 'danger' | 'accent' | 'neutral';

export function isActiveDeployment(state: DeploymentState): boolean {
  return ACTIVE_DEPLOYMENT_STATES.has(state);
}

export function getDeploymentTone(state: DeploymentState): StatusTone {
  switch (state) {
    case 'READY':
    case 'ROLLED_BACK':
      return 'ok';
    case 'FAILED':
      return 'danger';
    case 'CANCELLED':
    case 'STOPPED':
      return 'neutral';
    default:
      return 'accent';
  }
}

export function getDeploymentLabel(state: DeploymentState): string {
  switch (state) {
    case 'REQUESTED':
      return 'Requested';
    case 'QUEUED':
      return 'Queued';
    case 'FETCHING_SOURCE':
      return 'Fetching source';
    case 'PREPARING_ENVIRONMENT':
      return 'Preparing environment';
    case 'INSTALLING_DEPENDENCIES':
      return 'Installing dependencies';
    case 'BUILDING':
      return 'Building';
    case 'PREPARING_RELEASE':
      return 'Preparing release';
    case 'STARTING_CANDIDATE':
      return 'Starting candidate';
    case 'HEALTH_CHECK':
      return 'Health check';
    case 'PROMOTING':
      return 'Promoting';
    case 'READY':
      return 'Ready';
    case 'FAILED':
      return 'Failed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'ROLLING_BACK':
      return 'Rolling back';
    case 'ROLLED_BACK':
      return 'Rolled back';
    case 'STOPPED':
      return 'Stopped';
    case 'RESTARTING':
      return 'Restarting';
  }
}

export function getAppStatusTone(status: AppStatus): StatusTone {
  switch (status) {
    case 'running':
      return 'ok';
    case 'deploying':
      return 'accent';
    case 'degraded':
      return 'warn';
    case 'failed':
      return 'danger';
    case 'idle':
    case 'stopped':
      return 'neutral';
  }
}

export function getAppStatusLabel(status: AppStatus): string {
  switch (status) {
    case 'idle':
      return 'Idle';
    case 'deploying':
      return 'Deploying';
    case 'running':
      return 'Running';
    case 'stopped':
      return 'Stopped';
    case 'degraded':
      return 'Degraded';
    case 'failed':
      return 'Failed';
  }
}

export function getCapabilityTone(status: string): StatusTone {
  switch (status) {
    case 'AVAILABLE':
      return 'ok';
    case 'AVAILABLE_WITH_CONFIGURATION':
      return 'warn';
    case 'BLOCKED_BY_ADMIN_PERMISSIONS':
      return 'warn';
    default:
      return 'neutral';
  }
}

export function getCapabilityLabel(status: string): string {
  switch (status) {
    case 'AVAILABLE':
      return 'Available';
    case 'AVAILABLE_WITH_CONFIGURATION':
      return 'Needs config';
    case 'BLOCKED_BY_ADMIN_PERMISSIONS':
      return 'Blocked (host permissions)';
    case 'UNSUPPORTED':
      return 'Unavailable';
    default:
      return status;
  }
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatDuration(startedAt: string | null, finishedAt: string | null, nowMs?: number): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '—';
  const end = finishedAt ? Date.parse(finishedAt) : (nowMs ?? Date.now());
  if (!Number.isFinite(end) || end < start) return '—';
  const secs = Math.floor((end - start) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatRelativeTime(iso: string | null, nowMs?: number): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.floor(((nowMs ?? Date.now()) - ts) / 1000);
  if (diffSec < 0) return 'just now';
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

export function formatTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}
