import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatApiErrorMessage, parseApiErrorPayload } from '../api-error.js';
import { isMutatingMethod, parseCookieValue } from '../csrf.js';
import { parseDotenvText } from '../dotenv.js';
import {
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatUptime,
  getCapabilityLabel,
  getDeploymentTone,
  isActiveDeployment,
  shortSha,
  slugify,
} from '../format.js';
import {
  appendLogLines,
  createLogBuffer,
  filterLogLines,
  serializeLogLines,
} from '../log-buffer.js';
import type { BuildLogLine } from '../types.js';

function makeLine(sequence: number, stream: BuildLogLine['stream'], line: string): BuildLogLine {
  return {
    deploymentId: 'dep_1',
    sequence,
    stream,
    line,
    createdAt: '2026-12-19T12:00:00.000Z',
  };
}

describe('@meowdeploy/dashboard — pure logic', () => {
  it('deduplicates, orders, bounds, and filters deployment log lines', () => {
    let buf = createLogBuffer();
    buf = appendLogLines(buf, [
      makeLine(2, 'stdout', 'Building bundle'),
      makeLine(1, 'system', 'Starting build'),
      makeLine(2, 'stdout', 'Duplicate line ignored'),
      makeLine(3, 'stderr', 'Warning: peer dep mismatch'),
    ]);

    assert.equal(buf.lines.length, 3);
    assert.deepEqual(
      buf.lines.map((l) => l.sequence),
      [1, 2, 3],
    );
    assert.equal(buf.lastSequence, 3);
    assert.equal(buf.droppedCount, 0);

    // Bounded eviction keeps latest window and records droppedCount accurately.
    buf = appendLogLines(buf, [makeLine(4, 'stdout', 'Done')], 3);
    assert.equal(buf.lines.length, 3);
    assert.equal(buf.droppedCount, 1);
    assert.deepEqual(
      buf.lines.map((l) => l.sequence),
      [2, 3, 4],
    );

    const stderrOnly = filterLogLines(buf.lines, 'stderr', '');
    assert.equal(stderrOnly.length, 1);
    assert.equal(stderrOnly[0]!.sequence, 3);

    const searchHits = filterLogLines(buf.lines, 'all', 'BUNDLE');
    assert.equal(searchHits.length, 1);
    assert.equal(searchHits[0]!.sequence, 2);

    assert.equal(
      serializeLogLines([makeLine(1, 'stdout', 'ok'), makeLine(2, 'stderr', 'oops')]),
      '[stdout] ok\n[stderr] oops',
    );
  });

  it('parses cookies, CSRF mutating methods, and API error envelopes', () => {
    assert.equal(parseCookieValue('foo=bar; md_csrf=abc%2B123; x=1', 'md_csrf'), 'abc+123');
    assert.equal(parseCookieValue('foo=bar', 'md_csrf'), null);
    assert.equal(parseCookieValue('', 'md_csrf'), null);

    assert.equal(isMutatingMethod('GET'), false);
    assert.equal(isMutatingMethod('HEAD'), false);
    assert.equal(isMutatingMethod('post'), true);
    assert.equal(isMutatingMethod('PUT'), true);
    assert.equal(isMutatingMethod('PATCH'), true);
    assert.equal(isMutatingMethod('DELETE'), true);

    const err = parseApiErrorPayload(400, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed.',
        details: {
          issues: [{ path: 'slug', message: 'Invalid format.' }],
        },
      },
    });
    assert.equal(err.status, 400);
    assert.equal(err.code, 'VALIDATION_ERROR');
    assert.match(formatApiErrorMessage(err), /slug: Invalid format\./);

    const totpErr = parseApiErrorPayload(401, {
      error: {
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Two-factor authentication code is required.',
        details: { totpRequired: true },
      },
    });
    assert.equal(totpErr.details?.totpRequired, true);

    const fallback = parseApiErrorPayload(0, null);
    assert.match(fallback.message, /Could not reach/);
  });

  it('formats durations, sizes, SHAs, slugs, and status metadata deterministically', () => {
    const base = Date.parse('2026-12-19T12:00:00.000Z');
    assert.equal(shortSha('abcdef1234567890'), 'abcdef12');
    assert.equal(shortSha(null), '—');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(2048), '2.0 KB');
    assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
    assert.equal(formatUptime(90), '1m 30s');
    assert.equal(formatUptime(3665), '1h 1m');
    assert.equal(formatDuration('2026-12-19T12:00:00.000Z', '2026-12-19T12:02:05.000Z'), '2m 5s');
    assert.equal(formatRelativeTime('2026-12-19T11:55:00.000Z', base), '5m ago');
    assert.equal(slugify('  My Cool App!! '), 'my-cool-app');
    assert.equal(isActiveDeployment('BUILDING'), true);
    assert.equal(isActiveDeployment('READY'), false);
    assert.equal(getDeploymentTone('FAILED'), 'danger');
    assert.equal(getDeploymentTone('READY'), 'ok');
    assert.equal(getCapabilityLabel('BLOCKED_BY_ADMIN_PERMISSIONS'), 'Blocked (host permissions)');
  });

  it('parses .env bulk imports and reports per-line validation errors honestly', () => {
    const ok = parseDotenvText(
      [
        '# Comment line',
        '',
        'PORT=3000',
        'export API_KEY="hello=world\\nline2"',
        "SINGLE='keep # literal'",
        'DATABASE_URL=postgres://user:pass@db/app?sslmode=require # trailing comment',
        'PORT=8080',
      ].join('\n'),
    );
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.entries.length, 4);
    assert.deepEqual(
      ok.entries.map((e) => [e.key, e.value]),
      [
        ['PORT', '8080'],
        ['API_KEY', 'hello=world\nline2'],
        ['SINGLE', 'keep # literal'],
        ['DATABASE_URL', 'postgres://user:pass@db/app?sslmode=require'],
      ],
    );

    const bad = parseDotenvText('BAD-KEY=1\nNOEQUALS\nUNTERM="abc');
    assert.equal(bad.entries.length, 0);
    assert.equal(bad.errors.length, 3);

    const tooMany = parseDotenvText(
      Array.from({ length: 101 }, (_, i) => `KEY_${i}=${i}`).join('\n'),
    );
    assert.ok(tooMany.errors.some((e) => /at most 100/.test(e.message)));
  });
});
