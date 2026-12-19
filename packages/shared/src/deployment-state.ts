import { z } from 'zod';
import { StateTransitionError } from './errors.js';

export const DEPLOYMENT_STATES = [
  'REQUESTED',
  'QUEUED',
  'FETCHING_SOURCE',
  'PREPARING_ENVIRONMENT',
  'INSTALLING_DEPENDENCIES',
  'BUILDING',
  'PREPARING_RELEASE',
  'STARTING_CANDIDATE',
  'HEALTH_CHECK',
  'PROMOTING',
  'READY',
  'FAILED',
  'CANCELLED',
  'ROLLING_BACK',
  'ROLLED_BACK',
  'STOPPED',
  'RESTARTING',
] as const;

export const DeploymentStateSchema = z.enum(DEPLOYMENT_STATES);
export type DeploymentState = z.infer<typeof DeploymentStateSchema>;

export const ACTIVE_DEPLOYMENT_STATES: ReadonlySet<DeploymentState> = new Set([
  'REQUESTED',
  'QUEUED',
  'FETCHING_SOURCE',
  'PREPARING_ENVIRONMENT',
  'INSTALLING_DEPENDENCIES',
  'BUILDING',
  'PREPARING_RELEASE',
  'STARTING_CANDIDATE',
  'HEALTH_CHECK',
  'PROMOTING',
  'ROLLING_BACK',
  'RESTARTING',
]);

export const TERMINAL_DEPLOYMENT_STATES: ReadonlySet<DeploymentState> = new Set([
  'FAILED',
  'CANCELLED',
  'ROLLED_BACK',
  'STOPPED',
]);

export const DEPLOYMENT_TRANSITIONS: Readonly<
  Record<DeploymentState, readonly DeploymentState[]>
> = {
  REQUESTED: ['QUEUED', 'CANCELLED', 'FAILED'],
  QUEUED: ['FETCHING_SOURCE', 'ROLLING_BACK', 'CANCELLED', 'FAILED'],
  FETCHING_SOURCE: ['PREPARING_ENVIRONMENT', 'CANCELLED', 'FAILED'],
  PREPARING_ENVIRONMENT: ['INSTALLING_DEPENDENCIES', 'BUILDING', 'PREPARING_RELEASE', 'CANCELLED', 'FAILED'],
  INSTALLING_DEPENDENCIES: ['BUILDING', 'PREPARING_RELEASE', 'CANCELLED', 'FAILED'],
  BUILDING: ['PREPARING_RELEASE', 'CANCELLED', 'FAILED'],
  PREPARING_RELEASE: ['STARTING_CANDIDATE', 'PROMOTING', 'CANCELLED', 'FAILED'],
  STARTING_CANDIDATE: ['HEALTH_CHECK', 'CANCELLED', 'FAILED'],
  HEALTH_CHECK: ['PROMOTING', 'CANCELLED', 'FAILED'],
  PROMOTING: ['READY', 'FAILED'],
  READY: ['RESTARTING', 'STOPPED', 'ROLLING_BACK', 'FAILED'],
  RESTARTING: ['STARTING_CANDIDATE', 'HEALTH_CHECK', 'READY', 'STOPPED', 'FAILED'],
  ROLLING_BACK: ['STARTING_CANDIDATE', 'HEALTH_CHECK', 'PROMOTING', 'ROLLED_BACK', 'FAILED'],
  ROLLED_BACK: ['READY', 'STOPPED', 'RESTARTING'],
  STOPPED: ['RESTARTING', 'STARTING_CANDIDATE'],
  FAILED: ['QUEUED'],
  CANCELLED: ['QUEUED'],
};

export function canTransitionDeploymentState(
  from: DeploymentState,
  to: DeploymentState,
): boolean {
  return DEPLOYMENT_TRANSITIONS[from].includes(to);
}

export function assertDeploymentTransition(
  from: DeploymentState,
  to: DeploymentState,
): void {
  if (!canTransitionDeploymentState(from, to)) {
    throw new StateTransitionError(from, to, 'Deployment');
  }
}

export function isActiveDeploymentState(state: DeploymentState): boolean {
  return ACTIVE_DEPLOYMENT_STATES.has(state);
}

export function isTerminalDeploymentState(state: DeploymentState): boolean {
  return TERMINAL_DEPLOYMENT_STATES.has(state);
}
