export interface ApiErrorIssue {
  path: string;
  message: string;
}

export interface ApiErrorDetails {
  issues?: ApiErrorIssue[];
  totpRequired?: boolean;
  lockedUntil?: string;
  capability?: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: ApiErrorDetails;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: ApiErrorDetails;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
  }
}

export function parseApiErrorPayload(status: number, body: unknown): ApiError {
  if (body && typeof body === 'object' && 'error' in body) {
    const err = (body as { error?: unknown }).error;
    if (err && typeof err === 'object') {
      const rec = err as {
        code?: unknown;
        message?: unknown;
        details?: unknown;
      };
      const code = typeof rec.code === 'string' ? rec.code : `HTTP_${status}`;
      const message =
        typeof rec.message === 'string' && rec.message.trim() !== ''
          ? rec.message
          : `Request failed with status ${status}.`;
      const details =
        rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
          ? (rec.details as ApiErrorDetails)
          : undefined;
      return new ApiError({ status, code, message, ...(details ? { details } : {}) });
    }
  }

  return new ApiError({
    status,
    code: `HTTP_${status}`,
    message:
      status === 0
        ? 'Could not reach the MeowDeploy server. Check that it is running.'
        : `Request failed with status ${status}.`,
  });
}

export function formatApiErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const issues = err.details?.issues;
    if (Array.isArray(issues) && issues.length > 0) {
      const first = issues
        .slice(0, 3)
        .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
        .join(' ');
      return `${err.message} ${first}`.trim();
    }
    return err.message;
  }
  if (err instanceof Error && err.message.trim() !== '') {
    return err.message;
  }
  return 'An unexpected error occurred.';
}
