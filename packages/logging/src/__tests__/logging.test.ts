import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { REDACTED } from '@meowdeploy/shared';
import { BoundedLogBuffer, createLogger, FileLogSink } from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@meowdeploy/logging', () => {
  it('enforces bounded capacity on BoundedLogBuffer (ring eviction)', () => {
    const buffer = new BoundedLogBuffer(3);
    for (let i = 1; i <= 5; i += 1) {
      buffer.push({
        timestamp: new Date().toISOString(),
        level: 'info',
        component: 'test',
        message: `msg-${i}`,
      });
    }

    assert.equal(buffer.size, 3);
    assert.deepEqual(
      buffer.getAll().map((e) => e.message),
      ['msg-3', 'msg-4', 'msg-5'],
    );
  });

  it('filters by level, component, and search query', () => {
    const buffer = new BoundedLogBuffer(10);
    const logger = createLogger({ level: 'debug', component: 'core', buffer });
    const child = logger.child('build');

    logger.debug('trace detail');
    logger.info('boot complete');
    child.warn('slow dependency install', { package: 'vite' });
    child.error('build failed', { exitCode: 1 });

    assert.equal(buffer.getAll({ level: 'warn' }).length, 2);
    assert.equal(buffer.getAll({ component: 'core.build' }).length, 2);
    assert.equal(buffer.getAll({ search: 'vite' }).length, 1);
  });

  it('redacts secrets in both messages and structured fields', () => {
    const buffer = new BoundedLogBuffer(10);
    const logger = createLogger({
      level: 'info',
      component: 'auth',
      buffer,
      extraSecrets: ['raw-deploy-secret-42'],
    });

    logger.info('login attempt with raw-deploy-secret-42', {
      apiKey: 'should-not-appear',
      nested: { sessionToken: 'also-hidden' },
    });

    const entry = buffer.getAll()[0]!;
    assert.equal(entry.message.includes('raw-deploy-secret-42'), false);
    assert.equal(entry.message.includes(REDACTED), true);
    assert.equal(entry.fields?.apiKey, REDACTED);
    assert.equal((entry.fields?.nested as Record<string, unknown>).sessionToken, REDACTED);
  });

  it('writes JSON lines to a 0600 file and rotates when maxBytes is exceeded', () => {
    const dir = makeTempDir('md-logs-');
    const logPath = path.join(dir, 'platform.log');
    const sink = new FileLogSink(logPath, { maxBytes: 180 });
    const logger = createLogger({ level: 'info', component: 'server', sinks: [sink] });

    logger.info('first log line with padding text for rotation test');
    logger.info('second log line with padding text for rotation test');
    logger.info('third log line with padding text for rotation test');
    logger.close();

    assert.equal(fs.existsSync(logPath), true);
    assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(`${logPath}.1`), true);
    assert.equal(fs.statSync(`${logPath}.1`).mode & 0o777, 0o600);

    const parsed = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n')[0]!);
    assert.equal(parsed.component, 'server');
  });
});
