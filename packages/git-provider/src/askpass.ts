import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GitCredentialInput {
  username?: string;
  token: string;
}

export interface AskpassContext {
  env: Record<string, string>;
  extraSecrets: string[];
  helperDir: string;
}

const ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  *Username*|*username*)
    printf '%s\\n' "\${MEOWDEPLOY_GIT_USERNAME:-x-access-token}"
    ;;
  *Password*|*password*|*Token*|*token*)
    printf '%s\\n' "\${MEOWDEPLOY_GIT_TOKEN:-}"
    ;;
  *)
    printf '%s\\n' "\${MEOWDEPLOY_GIT_TOKEN:-}"
    ;;
esac
`;

/**
 * Creates an ephemeral `0700` GIT_ASKPASS helper script that reads credentials
 * strictly from child environment variables (never embedded on disk or in URLs)
 * and unconditionally deletes the temporary directory when finished.
 */
export async function withTempAskpass<T>(
  credential: GitCredentialInput | undefined,
  fn: (ctx: AskpassContext) => Promise<T>,
  tempBaseDir?: string,
): Promise<T> {
  const baseEnv: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ASKPASS: '/bin/false',
  };

  if (!credential) {
    return fn({ env: baseEnv, extraSecrets: [], helperDir: '' });
  }

  const root = tempBaseDir ?? os.tmpdir();
  const helperDir = fs.mkdtempSync(path.join(root, 'md-askpass-'));
  fs.chmodSync(helperDir, 0o700);
  const scriptPath = path.join(helperDir, 'askpass.sh');
  fs.writeFileSync(scriptPath, ASKPASS_SCRIPT, { mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);

  const env: Record<string, string> = {
    ...baseEnv,
    GIT_ASKPASS: scriptPath,
    MEOWDEPLOY_GIT_USERNAME: credential.username?.trim() || 'x-access-token',
    MEOWDEPLOY_GIT_TOKEN: credential.token,
  };

  const extraSecrets = credential.token.length >= 4 ? [credential.token] : [];

  try {
    return await fn({ env, extraSecrets, helperDir });
  } finally {
    try {
      fs.rmSync(helperDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp askpass dir.
    }
  }
}
