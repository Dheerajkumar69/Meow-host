import fs from 'node:fs';
import path from 'node:path';
import { resolveAuth } from '../api-client.js';
import { saveProjectLink } from '../credentials.js';
import { printResult } from '../output.js';
import {
  CliError,
  CliExitCode,
  parseCommandArgs,
  PROJECT_LINK_FILENAME,
  type CliContext,
  type ProjectLinkConfig,
} from '../types.js';

export async function handleInit(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    strings: ['project', 'app', 'env'],
    booleans: ['force'],
  });

  const targetPath = path.join(ctx.cwd, PROJECT_LINK_FILENAME);
  if (fs.existsSync(targetPath) && !parsed.flags.force) {
    throw new CliError(
      `${PROJECT_LINK_FILENAME} already exists in ${ctx.cwd}. Pass --force to overwrite.`,
      { exitCode: CliExitCode.USAGE, code: 'ALREADY_INITIALIZED' },
    );
  }

  const auth = resolveAuth(ctx, false);
  const envName = typeof parsed.flags.env === 'string' ? parsed.flags.env.trim() : 'production';
  if (envName !== 'production' && envName !== 'preview' && envName !== 'development') {
    throw new CliError('--env must be production, preview, or development.', {
      exitCode: CliExitCode.USAGE,
    });
  }

  const config: ProjectLinkConfig = {
    version: 1,
    serverUrl: auth.url,
    environment: envName,
    ...(typeof parsed.flags.project === 'string' ? { projectSlug: parsed.flags.project.trim() } : {}),
    ...(typeof parsed.flags.app === 'string' ? { appSlug: parsed.flags.app.trim() } : {}),
  };

  const savedPath = saveProjectLink(ctx.cwd, config);
  printResult(ctx, { ok: true, path: savedPath, config }, (val) =>
    `Initialized MeowDeploy link config at ${val.path}.`,
  );
}
