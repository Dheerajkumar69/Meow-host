import type { GitProviderName } from '../url-validation.js';
import { BitbucketProviderAdapter } from './bitbucket.js';
import { GitHubProviderAdapter } from './github.js';
import { GitLabProviderAdapter } from './gitlab.js';
import type { GitAutomationProviderAdapter } from './types.js';

export * from './types.js';
export * from './http.js';
export * from './github.js';
export * from './gitlab.js';
export * from './bitbucket.js';

const githubAdapter = new GitHubProviderAdapter();
const gitlabAdapter = new GitLabProviderAdapter();
const bitbucketAdapter = new BitbucketProviderAdapter();

export function getAutomationProviderAdapter(
  provider: GitProviderName,
): GitAutomationProviderAdapter | null {
  switch (provider) {
    case 'github':
      return githubAdapter;
    case 'gitlab':
      return gitlabAdapter;
    case 'bitbucket':
      return bitbucketAdapter;
    default:
      return null;
  }
}

export function listAutomationProviders(): GitAutomationProviderAdapter[] {
  return [githubAdapter, gitlabAdapter, bitbucketAdapter];
}
