import {
  getAppStatusLabel,
  getAppStatusTone,
  getCapabilityLabel,
  getCapabilityTone,
  getDeploymentLabel,
  getDeploymentTone,
  isActiveDeployment,
  type StatusTone,
} from '../lib/format';
import type { AppStatus, DeploymentState } from '../lib/types';

export function StatusBadge({
  tone,
  label,
  pulse = false,
}: {
  tone: StatusTone;
  label: string;
  pulse?: boolean;
}) {
  return (
    <span className={`badge badge-${tone}`}>
      <span className={`badge-dot${pulse ? ' pulse' : ''}`} aria-hidden="true" />
      {label}
    </span>
  );
}

export function DeploymentStateBadge({ state }: { state: DeploymentState }) {
  return (
    <StatusBadge
      tone={getDeploymentTone(state)}
      label={getDeploymentLabel(state)}
      pulse={isActiveDeployment(state)}
    />
  );
}

export function AppStatusBadge({ status }: { status: AppStatus }) {
  return (
    <StatusBadge
      tone={getAppStatusTone(status)}
      label={getAppStatusLabel(status)}
      pulse={status === 'deploying'}
    />
  );
}

export function CapabilityBadge({ status }: { status: string }) {
  return (
    <StatusBadge
      tone={getCapabilityTone(status)}
      label={getCapabilityLabel(status)}
    />
  );
}
