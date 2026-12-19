import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import { TypedEventBus, type PlatformEventMap } from '@meowdeploy/shared';
import { getNextCronRun, parseCronExpression, validateTimezone } from '../cron.js';
import { JobScheduler } from '../scheduler.js';

describe('@meowdeploy/scheduler — cron & timezone parser', () => {
  it('parses wildcards, ranges, steps, lists, named days/months, and presets', () => {
    const step = parseCronExpression('*/15 9-17 * JAN-MAR MON-FRI');
    assert.deepEqual([...step.minutes], [0, 15, 30, 45]);
    assert.equal(step.hours.has(9), true);
    assert.equal(step.hours.has(18), false);
    assert.equal(step.months.has(2), true);
    assert.equal(step.daysOfWeek.has(1), true);
    assert.equal(step.daysOfWeek.has(0), false);

    const daily = parseCronExpression('@daily');
    assert.deepEqual([...daily.minutes], [0]);
    assert.deepEqual([...daily.hours], [0]);

    assert.throws(() => parseCronExpression('not a cron'));
    assert.throws(() => parseCronExpression('61 * * * *'));
    assert.throws(() => validateTimezone('Mars/Olympus_Mons'));
  });

  it('computes timezone-aware next run times accurately', () => {
    // 09:00 Asia/Kolkata (UTC+5:30) == 03:30 UTC
    const from = new Date('2026-12-20T00:00:00.000Z');
    const next = getNextCronRun('0 9 * * *', 'Asia/Kolkata', from);
    assert.equal(next.toISOString(), '2026-12-20T03:30:00.000Z');
  });
});

describe('@meowdeploy/scheduler — execution, overlap, retries, redaction & recovery', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('runs safe arg-array commands, redacts runtime secrets, prevents overlap, retries, and recovers stale jobs', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sched-'));
    dirs.push(homeDir);
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 3));
    const dbContext = await createDatabaseContext({ dbPath: ':memory:', keyManager });
    try {
      const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(50) });
      const eventBus = new TypedEventBus<PlatformEventMap>();
      const failedCalls: string[] = [];

      const proj = dbContext.repos.projects.create({ slug: 'p', name: 'P' });
      const app = dbContext.repos.applications.create({ projectId: proj.id, slug: 'worker', name: 'Worker', type: 'worker' });
      dbContext.repos.environments.setVariable({
        applicationId: app.id,
        environment: 'production',
        scope: 'runtime',
        key: 'API_SECRET',
        value: 'SUPER_SECRET_CRON_TOKEN_999',
        isSecret: true,
      });

      const scheduler = new JobScheduler({
        homeDir,
        dbContext,
        eventBus,
        logger,
        maxConcurrentJobs: 2,
        onJobFailed(info) {
          failedCalls.push(info.jobId);
        },
      });

      // 1. Secret redaction in output excerpt + shell:false
      const okJob = dbContext.repos.jobs.create({
        applicationId: app.id,
        name: 'echo-secret',
        cronExpression: '@hourly',
        timezone: 'UTC',
        command: [process.execPath, '-e', 'console.log("tok=" + process.env.API_SECRET)'],
        nextRunAt: new Date(Date.now() - 1000).toISOString(),
      });
      const okExec = await scheduler.runNow(okJob.id);
      assert.equal(okExec.status, 'succeeded');
      assert.equal(okExec.outputExcerpt?.includes('SUPER_SECRET_CRON_TOKEN_999'), false);

      // 2. Overlap prevention (skip)
      const slowJob = dbContext.repos.jobs.create({
        name: 'slow',
        cronExpression: '@daily',
        timezone: 'UTC',
        overlapPolicy: 'skip',
        command: [process.execPath, '-e', 'setTimeout(() => process.exit(0), 250)'],
      });
      const [r1, r2] = await Promise.all([scheduler.runNow(slowJob.id), scheduler.runNow(slowJob.id)]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, ['skipped', 'succeeded']);

      // 3. Retries + failure notification
      const failJob = dbContext.repos.jobs.create({
        name: 'failing',
        cronExpression: '@daily',
        timezone: 'UTC',
        maxRetries: 1,
        retryBackoffMs: 50,
        command: [process.execPath, '-e', 'process.exit(2)'],
      });
      const failExec = await scheduler.runNow(failJob.id);
      assert.equal(failExec.status, 'failed');
      assert.equal(failExec.attempt, 2);
      assert.deepEqual(failedCalls, [failJob.id]);

      // 4. Restart recovery marks stale running execution failed
      const stale = dbContext.repos.jobs.recordExecution({ jobId: okJob.id, status: 'running' });
      const rec = scheduler.recoverInterrupted();
      assert.ok(rec.failedCount >= 1);
      assert.equal(dbContext.repos.jobs.findExecutionById(stale.id)?.status, 'failed');

      await scheduler.stop();
    } finally {
      dbContext.close();
    }
  });
});
