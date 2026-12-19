import net from 'node:net';
import { DomainError } from '@meowdeploy/shared';

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ValidatedDomain {
  hostname: string;
  baseDomain: string;
  isWildcard: boolean;
}

export function validateAndNormalizeHostname(raw: string): ValidatedDomain {
  if (typeof raw !== 'string') {
    throw new DomainError('Hostname must be a string.');
  }
  const lowered = raw.trim().toLowerCase().replace(/\.$/, '');
  if (lowered.length === 0 || lowered.length > 253) {
    throw new DomainError('Hostname must be between 1 and 253 characters.');
  }
  if (
    lowered.includes('://') ||
    lowered.includes('/') ||
    lowered.includes('\\') ||
    lowered.includes(':') ||
    /[\s\r\n\0;@]/.test(lowered)
  ) {
    throw new DomainError('Provide a bare hostname without scheme, port, path, or control characters.');
  }

  let isWildcard = false;
  let baseDomain = lowered;
  if (lowered.startsWith('*.')) {
    isWildcard = true;
    baseDomain = lowered.slice(2);
  } else if (lowered.includes('*')) {
    throw new DomainError('Wildcard "*" is only permitted as the leftmost DNS label (*.example.com).');
  }

  if (net.isIP(baseDomain) !== 0) {
    throw new DomainError('IP addresses cannot be attached as custom domains.');
  }

  const labels = baseDomain.split('.');
  if (labels.length < 2) {
    throw new DomainError('Hostname must contain at least two DNS labels (e.g. app.example.com).');
  }
  if (isWildcard && labels.length < 2) {
    throw new DomainError('Wildcard domain must cover a valid base domain (e.g. *.example.com).');
  }
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) {
      throw new DomainError(`Invalid DNS label '${label}' in hostname '${raw}'.`);
    }
  }

  const tld = labels[labels.length - 1]!;
  if (/^\d+$/.test(tld)) {
    throw new DomainError('Hostname top-level domain cannot be purely numeric.');
  }

  return { hostname: lowered, baseDomain, isWildcard };
}

export function getVerificationRecordName(hostname: string): string {
  const { baseDomain } = validateAndNormalizeHostname(hostname);
  return `_meowdeploy.${baseDomain}`;
}

export function buildPreviewHostname(appSlug: string, prNumber: number, baseDomain: string): string {
  if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 999_999_999) {
    throw new DomainError('Pull request number must be a positive integer.');
  }
  const cleanBase = validateAndNormalizeHostname(baseDomain);
  if (cleanBase.isWildcard) {
    throw new DomainError('Preview base domain must not itself contain a wildcard prefix.');
  }

  const safeSlug = appSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!safeSlug) {
    throw new DomainError('Application slug cannot produce a valid preview DNS label.');
  }

  const label = `pr-${prNumber}-${safeSlug}`.slice(0, 63).replace(/-+$/g, '');
  const full = `${label}.${cleanBase.baseDomain}`;
  return validateAndNormalizeHostname(full).hostname;
}
