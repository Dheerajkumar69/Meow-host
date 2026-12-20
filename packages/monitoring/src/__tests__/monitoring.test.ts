import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import { TypedEventBus, type PlatformEventMap } from '@meowdeploy/shared';
import { MetricsCollector } from '../collector.js';
import { NotificationDispatcher } from '../notifications.js';
import {
  computeCpuPercent,
  measureDirectorySize,
  parseNvidiaSmiCsv,
  parseProcMounts,
  parseProcessStatForMetrics,
  readAllDiskUsages,
  readCpuTemperatureCelsius,
  readDiskUsage,
  readHostSwapInfo,
  readNetworkTotals,
  readProcessMetrics,
} from '../proc-metrics.js';

describe('@meowdeploy/monitoring — /proc & directory metrics', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('computes CPU percent deltas, parses /proc/stat lines, verifies PID identity, and reads disk usage', () => {
    assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
    assert.equal(computeCpuPercent(null, { idle: 10, total: 20 }), null);

    const parsed = parseProcessStatForMetrics('1234 (my (weird) proc) S 1 1 1 0 -1 0 0 0 0 0 10 20 0 0 20 0 4 0 987654 0 0');
    assert.ok(parsed);
    assert.equal(parsed.pid, 1234);
    assert.equal(parsed.utime, 10);
    assert.equal(parsed.stime, 20);
    assert.equal(parsed.startTimeTicks, '987654');

    const self = readProcessMetrics(process.pid);
    assert.ok(self && self.rssBytes > 0);
    // Mismatched starttime must return null (PID reuse guard).
    assert.equal(readProcessMetrics(process.pid, '999999999999'), null);

    const disk = readDiskUsage(os.tmpdir());
    assert.ok(disk && disk.totalBytes > 0);
  });

  it('measures directory sizes safely without following symlinks', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dir-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'md-out-'));
    dirs.push(base, outside);
    fs.writeFileSync(path.join(base, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x'.repeat(10_000));
    fs.symlinkSync(outside, path.join(base, 'escape-link'));

    const res = measureDirectorySize(base, base);
    assert.equal(res.bytes, 5);
    assert.equal(res.fileCount, 1);
  });

  it('collects bounded ring buffers and exposes honest hard-limits disclosure', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-col-'));
    dirs.push(homeDir);
    const dbContext = await createDatabaseContext({
      dbPath: ':memory:',
      keyManager: new StaticKeyManager(Buffer.alloc(32, 4)),
    });
    try {
      const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(50) });
      const eventBus = new TypedEventBus<PlatformEventMap>();
      const collector = new MetricsCollector({
        homeDir,
        dbContext,
        eventBus,
        logger,
        historySize: 10,
      });
      for (let i = 0; i < 15; i += 1) collector.collect();
      const host = collector.getHostMetrics();
      assert.equal(host.history.length, 10);
      assert.equal(host.limits.hardLimitsAvailable, false);
      assert.equal(host.limits.cgroupEnforcement, 'UNSUPPORTED');
      assert.ok(host.latest.cpuCores >= 1);
      assert.ok(Array.isArray(host.latest.disks));
      assert.ok(Array.isArray(host.latest.gpus));
    } finally {
      dbContext.close();
    }
  });

  it('parses swap, CPU temperature, mounts, network totals, and nvidia-smi CSV safely', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-vitals-'));
    dirs.push(tmp);

    const meminfoPath = path.join(tmp, 'meminfo');
    fs.writeFileSync(meminfoPath, 'MemTotal: 16384 kB\nSwapTotal: 8192 kB\nSwapFree: 2048 kB\n');
    const swap = readHostSwapInfo(meminfoPath);
    assert.ok(swap);
    assert.equal(swap.usedPercent, 75);

    const hwmonDir = path.join(tmp, 'hwmon');
    fs.mkdirSync(path.join(hwmonDir, 'hwmon0'), { recursive: true });
    fs.writeFileSync(path.join(hwmonDir, 'hwmon0', 'name'), 'nvme\n');
    fs.writeFileSync(path.join(hwmonDir, 'hwmon0', 'temp1_input'), '42000\n');
    fs.mkdirSync(path.join(hwmonDir, 'hwmon1'), { recursive: true });
    fs.writeFileSync(path.join(hwmonDir, 'hwmon1', 'name'), 'coretemp\n');
    fs.writeFileSync(path.join(hwmonDir, 'hwmon1', 'temp1_input'), '61500\n');
    assert.equal(readCpuTemperatureCelsius({ hwmonDir, thermalDir: path.join(tmp, 'missing') }), 61.5);

    const mountsRaw = [
      'proc /proc proc rw 0 0',
      'tmpfs /run tmpfs rw 0 0',
      '/dev/loop0 /snap/core20/1 squashfs ro 0 0',
      '/dev/nvme0n1p2 / ext4 rw 0 0',
      '/dev/nvme0n1p2 /var/lib/bind ext4 rw 0 0',
      '/dev/sda1 /data/aicoe_gpu ext4 rw 0 0',
    ].join('\n');
    const parsedMounts = parseProcMounts(mountsRaw);
    assert.equal(parsedMounts.length, 3);

    const mountsFile = path.join(tmp, 'mounts');
    fs.writeFileSync(mountsFile, mountsRaw);
    const disks = readAllDiskUsages({
      procMountsPath: mountsFile,
      statfs: (mp) => ({
        path: mp,
        totalBytes: mp === '/' ? 100 : 500,
        freeBytes: 50,
        availableBytes: 40,
        usedBytes: mp === '/' ? 50 : 450,
        usedPercent: mp === '/' ? 50 : 90,
      }),
    });
    assert.equal(disks.length, 2);
    assert.equal(disks[0]?.mountPoint, '/');
    assert.equal(disks[1]?.mountPoint, '/data/aicoe_gpu');

    const netFile = path.join(tmp, 'netdev');
    fs.writeFileSync(
      netFile,
      [
        'Inter-| Receive | Transmit',
        ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed',
        '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
        '  eth0: 2500 20 0 0 0 0 0 0 1200 15 0 0 0 0 0 0',
      ].join('\n'),
    );
    const net = readNetworkTotals(netFile);
    assert.ok(net);
    assert.equal(net.rxBytes, 2500);
    assert.equal(net.txBytes, 1200);
    assert.equal(net.interfaces.length, 1);

    const gpus = parseNvidiaSmiCsv(
      '0, NVIDIA A100-SXM4-40GB, 76, 48, 20480, 40960, 64, 215.5, 400.0, [N/A]\n',
    );
    assert.equal(gpus.length, 1);
    assert.equal(gpus[0]?.name, 'NVIDIA A100-SXM4-40GB');
    assert.equal(gpus[0]?.utilizationPercent, 76);
    assert.equal(gpus[0]?.memoryUsedPercent, 50);
    assert.equal(gpus[0]?.temperatureCelsius, 64);
    assert.equal(gpus[0]?.powerDrawWatts, 215.5);
    assert.equal(gpus[0]?.fanSpeedPercent, null);
  });
});

describe('@meowdeploy/monitoring — NotificationDispatcher', () => {
  it('signs webhooks with HMAC-SHA256, deduplicates by cooldown, redacts secrets, and handles email honestly', async () => {
    const dbContext = await createDatabaseContext({
      dbPath: ':memory:',
      keyManager: new StaticKeyManager(Buffer.alloc(32, 5)),
    });
    try {
      const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(50) });
      const eventBus = new TypedEventBus<PlatformEventMap>();
      const calls: Array<{ url: string; headers: Headers; body: string }> = [];

      const fetchImpl: typeof fetch = async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ''),
        });
        return new Response('ok', { status: 200 });
      };

      const dispatcher = new NotificationDispatcher({
        dbContext,
        eventBus,
        logger,
        fetchImpl,
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      const wh = dbContext.repos.notifications.create({
        name: 'ops-webhook',
        kind: 'webhook',
        events: ['deployment.failed'],
        cooldownSeconds: 600,
        config: { url: 'https://hooks.example.com/alert', secret: 'wh-sign-key' },
      });
      const email = dbContext.repos.notifications.create({
        name: 'email-deferred',
        kind: 'email',
        events: ['deployment.failed'],
        config: { to: 'ops@example.com' },
      });

      const first = await dispatcher.dispatch({
        eventType: 'deployment.failed',
        severity: 'warning',
        title: 'Deploy failed',
        summary: 'Failed with token=ghp_1234567890abcdefghij1234567890abcd',
        resourceId: 'app_1',
      });
      assert.equal(calls.length, 1);
      const expectedSig =
        'sha256=' + crypto.createHmac('sha256', 'wh-sign-key').update(calls[0]!.body).digest('hex');
      assert.equal(calls[0]!.headers.get('x-meowdeploy-signature'), expectedSig);
      assert.equal(calls[0]!.body.includes('ghp_1234567890'), false);

      const emailRes = first.find((r) => r.providerId === email.id);
      assert.equal(emailRes?.sent, false);
      assert.match(emailRes?.error ?? '', /SMTP/i);

      // Cooldown blocks immediate duplicate for webhook
      const second = await dispatcher.dispatch({
        eventType: 'deployment.failed',
        severity: 'warning',
        title: 'Deploy failed again',
        summary: 'still failing',
        resourceId: 'app_1',
      });
      assert.equal(second.find((r) => r.providerId === wh.id)?.sent, false);
      assert.equal(second.find((r) => r.providerId === wh.id)?.skippedReason, 'Cooldown window active.');
      assert.equal(calls.length, 1);
    } finally {
      dbContext.close();
    }
  });
});
