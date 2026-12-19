import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CapabilityStatus, StartupMode } from '@meowdeploy/shared';

export interface StartupAdapterStatus {
  mode: StartupMode;
  status: CapabilityStatus;
  details: string;
  adminInstructions?: string;
}

export interface StartupPersistenceReport {
  recommendedMode: StartupMode;
  canSurviveSshDisconnect: boolean;
  canSurviveDashboardRestart: boolean;
  canRecoverAfterReboot: boolean;
  lingerEnabled: boolean | null;
  systemdUserAvailable: boolean;
  systemdUserDirWritable: boolean;
  crontabAvailable: boolean;
  providerStartupConfigured: boolean;
  adapters: StartupAdapterStatus[];
}

export interface CommandProbeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type CommandProbe = (
  command: string,
  args: readonly string[],
) => Promise<CommandProbeResult>;

function defaultCommandProbe(command: string, args: readonly string[]): Promise<CommandProbeResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: 3_000, shell: false }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        resolve({
          ok: false,
          stdout: String(stdout ?? '').trim(),
          stderr: String(stderr ?? '').trim(),
          ...(code !== undefined ? { errorCode: String(code) } : {}),
        });
        return;
      }
      resolve({
        ok: true,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
      });
    });
  });
}

function isDirWritable(dirPath: string): boolean {
  try {
    if (fs.existsSync(dirPath)) {
      fs.accessSync(dirPath, fs.constants.W_OK);
      return true;
    }
    const parent = path.dirname(dirPath);
    if (parent !== dirPath && fs.existsSync(parent)) {
      fs.accessSync(parent, fs.constants.W_OK);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function detectStartupPersistence(options?: {
  probe?: CommandProbe;
  env?: Readonly<Record<string, string | undefined>>;
  userHome?: string;
  username?: string;
  checkWritable?: (dirPath: string) => boolean;
}): Promise<StartupPersistenceReport> {
  const probe = options?.probe ?? defaultCommandProbe;
  const env = options?.env ?? process.env;
  const userHome = options?.userHome ?? env.HOME ?? os.homedir();
  const username = options?.username ?? env.USER ?? os.userInfo().username;
  const checkWritable = options?.checkWritable ?? isDirWritable;

  const systemdUnitDir = path.join(userHome, '.config', 'systemd', 'user');
  const systemdUserDirWritable = checkWritable(systemdUnitDir);

  const systemdProbe = await probe('systemctl', ['--user', 'show-environment']);
  const systemdUserAvailable = systemdProbe.ok;

  let lingerEnabled: boolean | null = null;
  if (systemdUserAvailable) {
    const lingerProbe = await probe('loginctl', ['show-user', username, '-p', 'Linger', '--value']);
    if (lingerProbe.ok) {
      const value = lingerProbe.stdout.trim().toLowerCase();
      if (value === 'yes') lingerEnabled = true;
      else if (value === 'no') lingerEnabled = false;
    }
  }

  const crontabProbe = await probe('crontab', ['-l']);
  // Note: `crontab -l` exits non-zero with "no crontab for <user>" when installed and allowed.
  const crontabAvailable =
    crontabProbe.ok ||
    (crontabProbe.errorCode !== 'ENOENT' &&
      /no crontab/i.test(`${crontabProbe.stdout} ${crontabProbe.stderr}`));

  const providerStartupConfigured = Boolean(env.MEOWDEPLOY_PROVIDER_STARTUP?.trim());

  const adapters: StartupAdapterStatus[] = [
    systemdUserAvailable && systemdUserDirWritable && lingerEnabled === true
      ? {
          mode: 'systemd_user',
          status: 'AVAILABLE',
          details: 'systemd --user is running, user unit directory is writable, and Linger=yes.',
        }
      : systemdUserAvailable && systemdUserDirWritable
        ? {
            mode: 'systemd_user',
            status: 'BLOCKED_BY_ADMIN_PERMISSIONS',
            details:
              lingerEnabled === false
                ? 'systemd --user is available for the active login session, but Linger=no prevents reboot persistence.'
                : 'systemd --user is available, but Linger state could not be confirmed.',
            adminInstructions: `Ask an administrator to run: sudo loginctl enable-linger ${username}`,
          }
        : {
            mode: 'systemd_user',
            status: 'UNSUPPORTED',
            details: 'systemd --user service manager is not available or ~/.config/systemd/user is not writable.',
          },
    providerStartupConfigured
      ? {
          mode: 'provider_startup',
          status: 'AVAILABLE_WITH_CONFIGURATION',
          details: 'MEOWDEPLOY_PROVIDER_STARTUP is configured by the hosting environment.',
        }
      : {
          mode: 'provider_startup',
          status: 'UNSUPPORTED',
          details: 'No provider-supplied startup mechanism detected.',
        },
    crontabAvailable
      ? {
          mode: 'crontab',
          status: 'AVAILABLE_WITH_CONFIGURATION',
          details: 'User crontab is available and can run an @reboot startup entry when explicitly configured.',
        }
      : {
          mode: 'crontab',
          status: 'UNSUPPORTED',
          details:
            crontabProbe.errorCode === 'ENOENT'
              ? 'crontab binary is not installed on this host.'
              : 'crontab is unavailable or restricted for this user.',
        },
    {
      mode: 'manual',
      status: 'AVAILABLE',
      details:
        'Manual startup works without root. Note: nohup, screen, and tmux do not provide reboot persistence.',
    },
  ];

  let recommendedMode: StartupMode = 'manual';
  if (systemdUserAvailable && systemdUserDirWritable && lingerEnabled === true) {
    recommendedMode = 'systemd_user';
  } else if (providerStartupConfigured) {
    recommendedMode = 'provider_startup';
  } else if (crontabAvailable) {
    recommendedMode = 'crontab';
  }

  const canRecoverAfterReboot =
    (systemdUserAvailable && systemdUserDirWritable && lingerEnabled === true) ||
    providerStartupConfigured ||
    crontabAvailable;

  return {
    recommendedMode,
    canSurviveSshDisconnect: systemdUserAvailable || providerStartupConfigured,
    canSurviveDashboardRestart: true,
    canRecoverAfterReboot,
    lingerEnabled,
    systemdUserAvailable,
    systemdUserDirWritable,
    crontabAvailable,
    providerStartupConfigured,
    adapters,
  };
}

function escapeSystemdArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('systemd unit argument must not contain newlines or null bytes.');
  }
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function renderSystemdUserUnit(options: {
  description: string;
  execStart: readonly string[];
  workingDirectory: string;
  environment?: Readonly<Record<string, string>>;
}): string {
  if (options.execStart.length === 0) {
    throw new Error('execStart must not be empty.');
  }
  if (/[\r\n\0]/.test(options.description) || /[\r\n\0]/.test(options.workingDirectory)) {
    throw new Error('systemd unit description and workingDirectory must be single-line strings.');
  }

  const envLines = Object.entries(options.environment ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /[\r\n\0]/.test(v)) {
      throw new Error(`Invalid systemd environment variable '${k}'.`);
    }
    return `Environment=${escapeSystemdArg(`${k}=${v}`)}`;
  });

  return [
    '[Unit]',
    `Description=${options.description}`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${options.workingDirectory}`,
    `ExecStart=${options.execStart.map(escapeSystemdArg).join(' ')}`,
    ...envLines,
    'Restart=on-failure',
    'RestartSec=5',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}
