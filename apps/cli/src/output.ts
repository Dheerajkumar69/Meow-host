import { CliError, CliExitCode, type CliContext } from './types.js';

export function printResult<T>(
  ctx: CliContext,
  data: T,
  humanFormatter: (value: T) => string,
): void {
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  const rendered = humanFormatter(data);
  if (rendered.length > 0) {
    ctx.io.stdout(rendered.endsWith('\n') ? rendered : `${rendered}\n`);
  }
}

export function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return '(none)';
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - text.length));
  const headerLine = headers.map((h, i) => pad(h, widths[i]!)).join('  ');
  const sepLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = rows.map((row) =>
    headers.map((_, i) => pad(row[i] ?? '', widths[i]!)).join('  '),
  );
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

export async function readAllStdin(stream: NodeJS.ReadableStream, maxBytes = 65_536): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CliError(`Stdin input exceeds maximum size of ${maxBytes} bytes.`, {
        exitCode: CliExitCode.USAGE,
        code: 'INPUT_TOO_LARGE',
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function promptLine(
  ctx: CliContext,
  prompt: string,
  options: { hidden?: boolean } = {},
): Promise<string> {
  if (ctx.nonInteractive || !ctx.io.isTTY) {
    throw new CliError(
      `Cannot prompt for '${prompt}' in non-interactive mode. Provide the value via flags, env vars, or stdin.`,
      {
        exitCode: CliExitCode.USAGE,
        code: 'NON_INTERACTIVE_PROMPT',
      },
    );
  }

  return new Promise((resolve, reject) => {
    const stdin = ctx.io.stdin as NodeJS.ReadStream;
    let value = '';
    const wasRaw = Boolean(stdin.isRaw);

    ctx.io.stderr(prompt);
    if (options.hidden && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.resume();

    const cleanup = () => {
      stdin.off('data', onData);
      if (options.hidden && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          ctx.io.stderr('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          ctx.io.stderr('\n');
          reject(new CliError('Cancelled by user.', { exitCode: CliExitCode.ERROR, code: 'CANCELLED' }));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
        if (!options.hidden) {
          ctx.io.stderr(ch);
        }
      }
    };

    stdin.on('data', onData);
  });
}
