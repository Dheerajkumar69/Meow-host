import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  AtomicRouter,
  BoundedRateLimiter,
  buildForwardedHeaders,
  detectExternalProxies,
  IngressProxyServer,
  isIpInCidr,
  normalizeHostHeader,
  renderExternalProxyConfig,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'md-ingress-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateSelfSignedCert(cn: string, sanDns: string[] = [cn]): { certPem: string; keyPem: string } {
  const dir = makeTempDir('md-cert-');
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const extPath = path.join(dir, 'ext.cnf');
  fs.writeFileSync(
    extPath,
    `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${cn}\n[ext]\nsubjectAltName=${sanDns.map((d) => `DNS:${d}`).join(',')}\n`,
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '7',
      '-nodes',
      '-config',
      extPath,
    ],
    { stdio: 'pipe' },
  );
  return {
    certPem: fs.readFileSync(certPath, 'utf8'),
    keyPem: fs.readFileSync(keyPath, 'utf8'),
  };
}

function httpGet(options: {
  port: number;
  host?: string;
  hostname?: string;
  path?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.hostname ?? '127.0.0.1',
        port: options.port,
        path: options.path ?? '/',
        method: options.method ?? 'GET',
        headers: {
          ...(options.host ? { Host: options.host } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('@meowdeploy/ingress-manager', () => {
  it('routes exact, wildcard, and deepest wildcard hosts and rejects apex for wildcard', () => {
    const router = new AtomicRouter([
      { id: 'w1', applicationId: 'a1', hostname: '*.example.com', isWildcard: true, kind: 'proxy', targets: [] },
      { id: 'w2', applicationId: 'a2', hostname: '*.api.example.com', isWildcard: true, kind: 'proxy', targets: [] },
      { id: 'e1', applicationId: 'a3', hostname: 'docs.example.com', isWildcard: false, kind: 'proxy', targets: [] },
    ]);

    assert.equal(router.match('docs.example.com')?.id, 'e1');
    assert.equal(router.match('foo.example.com')?.id, 'w1');
    assert.equal(router.match('v1.api.example.com')?.id, 'w2');
    assert.equal(router.match('example.com'), null);
    assert.equal(router.match('DOCS.EXAMPLE.COM.')?.id, 'e1');

    // Atomic swap replaces table cleanly.
    const oldSnap = router.getSnapshot();
    router.swap([
      { id: 'e2', applicationId: 'a4', hostname: 'new.example.com', isWildcard: false, kind: 'proxy', targets: [] },
    ]);
    assert.equal(oldSnap.exact.get('docs.example.com')?.id, 'e1');
    assert.equal(router.match('docs.example.com'), null);
    assert.equal(router.match('new.example.com')?.id, 'e2');
  });

  it('validates Host headers, CIDR matching, and strips spoofed forwarded headers unless trusted', () => {
    assert.deepEqual(normalizeHostHeader('App.Example.COM.:8080'), {
      hostname: 'app.example.com',
      hostHeader: 'app.example.com:8080',
      port: '8080',
    });
    assert.equal(normalizeHostHeader('bad host\r\nX-Inject: 1'), null);
    assert.equal(normalizeHostHeader(''), null);

    assert.equal(isIpInCidr('127.0.0.1', '127.0.0.1/32'), true);
    assert.equal(isIpInCidr('::ffff:127.0.0.1', '127.0.0.0/8'), true);
    assert.equal(isIpInCidr('10.0.0.5', '127.0.0.0/8'), false);
    assert.equal(isIpInCidr('::1', '::1/128'), true);

    const fakeReq = {
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'x-forwarded-proto': 'https',
        'x-real-ip': '9.9.9.9',
        connection: 'keep-alive, x-secret-hop',
        'x-secret-hop': 'should-be-stripped',
        accept: '*/*',
      },
      socket: { remoteAddress: '198.51.100.10' },
    } as unknown as http.IncomingMessage;

    const untrusted = buildForwardedHeaders({
      req: fakeReq,
      isTls: false,
      localPort: 8080,
      hostHeader: 'app.example.com',
      trustUpstreamProxy: false,
      trustedProxyCidrs: ['127.0.0.1/32'],
    });
    assert.equal(untrusted['x-forwarded-for'], '198.51.100.10');
    assert.equal(untrusted['x-forwarded-proto'], 'http');
    assert.equal(untrusted['x-real-ip'], '198.51.100.10');
    assert.equal(untrusted['x-secret-hop'], undefined);

    const trustedReq = {
      ...fakeReq,
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as http.IncomingMessage;
    const trusted = buildForwardedHeaders({
      req: trustedReq,
      isTls: false,
      localPort: 8080,
      hostHeader: 'app.example.com',
      trustUpstreamProxy: true,
      trustedProxyCidrs: ['127.0.0.1/32'],
    });
    assert.equal(trusted['x-forwarded-for'], '1.2.3.4, 127.0.0.1');
    assert.equal(trusted['x-forwarded-proto'], 'https');
  });

  it('bounds rate-limiter memory with oldest-entry eviction', () => {
    const rl = new BoundedRateLimiter({ windowMs: 60_000, maxEntries: 3 });
    try {
      assert.equal(rl.check('a', 2, 1000).allowed, true);
      assert.equal(rl.check('b', 2, 1000).allowed, true);
      assert.equal(rl.check('c', 2, 1000).allowed, true);
      assert.equal(rl.size, 3);
      assert.equal(rl.check('d', 2, 1000).allowed, true);
      assert.equal(rl.size, 3);
      assert.equal(rl.check('b', 2, 1000).allowed, true);
      assert.equal(rl.check('b', 2, 1000).allowed, false);
    } finally {
      rl.dispose();
    }
  });

  it('proxies HTTP streaming, enforces body size 413, timeout 504, failover, and loopback SSRF guard', async () => {
    const backend = http.createServer((req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('too late');
        }, 500);
        return;
      }
      if (req.url === '/stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('chunk1-');
        setTimeout(() => res.end('chunk2'), 25);
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            xff: req.headers['x-forwarded-for'],
            xfp: req.headers['x-forwarded-proto'],
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
    });

    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = (backend.address() as net.AddressInfo).port;

    // Pick a closed port to test failover.
    const deadServer = net.createServer();
    await new Promise<void>((r) => deadServer.listen(0, '127.0.0.1', r));
    const deadPort = (deadServer.address() as net.AddressInfo).port;
    await new Promise<void>((r) => deadServer.close(() => r()));

    const proxy = new IngressProxyServer({
      port: 0,
      maxBodySizeBytes: 128,
      requestTimeoutMs: 150,
      rateLimitMaxPerMinute: 100,
    });
    const status = await proxy.start();
    const proxyPort = status.httpAddress!.port;

    try {
      // Loopback SSRF guard rejects non-loopback upstream target.
      assert.throws(() => {
        proxy.reloadRoutes([
          {
            id: 'bad',
            applicationId: 'app',
            hostname: 'evil.example.com',
            isWildcard: false,
            kind: 'proxy',
            targets: [{ host: '93.184.216.34', port: 8080 }],
          },
        ]);
      });

      proxy.reloadRoutes([
        {
          id: 'r1',
          applicationId: 'app1',
          hostname: 'app.example.com',
          isWildcard: false,
          kind: 'proxy',
          targets: [
            { host: '127.0.0.1', port: deadPort },
            { host: '127.0.0.1', port: backendPort },
          ],
        },
        {
          id: 'r2',
          applicationId: 'app2',
          hostname: 'limited.example.com',
          isWildcard: false,
          kind: 'proxy',
          rateLimitMaxPerMinute: 2,
          targets: [{ host: '127.0.0.1', port: backendPort }],
        },
      ]);

      // Failover from deadPort to live backendPort on idempotent GET.
      const ok = await httpGet({
        port: proxyPort,
        host: 'app.example.com',
        path: '/hello',
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(ok.status, 200);
      const parsed = JSON.parse(ok.body.toString('utf8'));
      assert.equal(parsed.url, '/hello');
      assert.equal(parsed.xfp, 'http'); // Untrusted client header stripped.

      // Streaming response.
      const streamed = await httpGet({
        port: proxyPort,
        host: 'app.example.com',
        path: '/stream',
      });
      assert.equal(streamed.status, 200);
      assert.equal(streamed.body.toString('utf8'), 'chunk1-chunk2');

      // Request body limit -> 413.
      const tooBig = await httpGet({
        port: proxyPort,
        host: 'app.example.com',
        path: '/upload',
        method: 'POST',
        body: 'x'.repeat(256),
      });
      assert.equal(tooBig.status, 413);

      // Timeout -> 504.
      const timedOut = await httpGet({
        port: proxyPort,
        host: 'app.example.com',
        path: '/slow',
      });
      assert.equal(timedOut.status, 504);

      // Unknown host -> 404.
      const unknown = await httpGet({
        port: proxyPort,
        host: 'missing.example.com',
      });
      assert.equal(unknown.status, 404);

      // Per-route rate limit -> 429 with Retry-After.
      assert.equal((await httpGet({ port: proxyPort, host: 'limited.example.com' })).status, 200);
      assert.equal((await httpGet({ port: proxyPort, host: 'limited.example.com' })).status, 200);
      const limited = await httpGet({ port: proxyPort, host: 'limited.example.com' });
      assert.equal(limited.status, 429);
      assert.ok(limited.headers['retry-after']);

      // Honest HTTPS status: no TLS listener bound and upstreamTlsTerminated=false.
      assert.equal(proxy.getStatus().httpsEnabled, false);
      assert.equal(proxy.getStatus().httpBound, true);
    } finally {
      await proxy.stop(100);
      await new Promise<void>((r) => backend.close(() => r()));
    }
  });

  it('proxies WebSocket upgrades bidirectionally and tears down cleanly', async () => {
    const wsServer = http.createServer();
    const wsSockets = new Set<net.Socket>();
    wsServer.on('upgrade', (req, socket) => {
      const tcpSock = socket as net.Socket;
      wsSockets.add(tcpSock);
      tcpSock.once('close', () => wsSockets.delete(tcpSock));
      tcpSock.on('error', () => tcpSock.destroy());
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      tcpSock.write(
        `HTTP/1.1 101 Switching Protocols\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      tcpSock.on('data', (chunk) => {
        if (!tcpSock.destroyed) tcpSock.write(chunk);
      });
    });
    await new Promise<void>((r) => wsServer.listen(0, '127.0.0.1', r));
    const wsPort = (wsServer.address() as net.AddressInfo).port;

    const proxy = new IngressProxyServer({ port: 0 });
    const status = await proxy.start();
    const proxyPort = status.httpAddress!.port;
    proxy.reloadRoutes([
      {
        id: 'ws',
        applicationId: 'app-ws',
        hostname: 'ws.example.com',
        isWildcard: false,
        kind: 'proxy',
        targets: [{ host: '127.0.0.1', port: wsPort }],
      },
    ]);

    try {
      const key = crypto.randomBytes(16).toString('base64');
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect(proxyPort, '127.0.0.1', () => {
          sock.write(
            `GET /socket HTTP/1.1\r\n` +
              `Host: ws.example.com\r\n` +
              `Upgrade: websocket\r\n` +
              `Connection: Upgrade\r\n` +
              `Sec-WebSocket-Key: ${key}\r\n` +
              `Sec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        let upgraded = false;
        let buf = '';
        sock.on('data', (chunk) => {
          if (!upgraded) {
            buf += chunk.toString('utf8');
            if (buf.includes('\r\n\r\n')) {
              assert.ok(buf.startsWith('HTTP/1.1 101'));
              upgraded = true;
              sock.write('ping-ws-payload');
            }
          } else {
            assert.equal(chunk.toString('utf8'), 'ping-ws-payload');
            sock.destroy();
            resolve();
          }
        });
        sock.on('error', reject);
      });

      await new Promise((r) => setTimeout(r, 50));
      assert.equal(proxy.getStatus().activeWebSockets, 0);
    } finally {
      for (const s of wsSockets) s.destroy();
      await proxy.stop(100);
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });

  it('serves static sites safely with SPA fallback, ETag/304, Range, gzip, and blocks secrets/traversal/symlinks', async () => {
    const baseDir = makeTempDir('md-static-');
    const siteDir = path.join(baseDir, 'release-1');
    const assetsDir = path.join(siteDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const outsideFile = path.join(baseDir, 'secret-outside.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET');
    fs.writeFileSync(path.join(siteDir, 'index.html'), `<!doctype html><html><body>SPA Home ${'a'.repeat(400)}</body></html>`);
    fs.writeFileSync(path.join(siteDir, '404.html'), '<h1>Custom Not Found</h1>');
    fs.writeFileSync(path.join(assetsDir, 'app.abcdef12.js'), 'console.log("hello world");');
    fs.writeFileSync(path.join(siteDir, '.meowdeploy-release.json'), '{"internal":true}');
    fs.writeFileSync(path.join(siteDir, '.env'), 'SECRET=123');
    fs.symlinkSync(outsideFile, path.join(siteDir, 'escape.txt'));

    const proxy = new IngressProxyServer({ port: 0 });
    const status = await proxy.start();
    const proxyPort = status.httpAddress!.port;
    proxy.reloadRoutes([
      {
        id: 'st',
        applicationId: 'app-st',
        hostname: 'site.example.com',
        isWildcard: false,
        kind: 'static',
        staticConfig: {
          rootDir: siteDir,
          allowedBaseDir: baseDir,
          spaFallback: true,
          customHeaders: { 'X-Custom-App': 'meow' },
        },
      },
    ]);

    try {
      // Index with gzip compression.
      const indexRes = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/',
        headers: { 'Accept-Encoding': 'gzip' },
      });
      assert.equal(indexRes.status, 200);
      assert.equal(indexRes.headers['content-encoding'], 'gzip');
      assert.equal(indexRes.headers['x-custom-app'], 'meow');
      assert.equal(indexRes.headers['x-content-type-options'], 'nosniff');
      const unzipped = zlib.gunzipSync(indexRes.body).toString('utf8');
      assert.ok(unzipped.includes('SPA Home'));

      // Conditional 304 via ETag.
      const etag = String(indexRes.headers.etag);
      const notMod = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/',
        headers: { 'If-None-Match': etag },
      });
      assert.equal(notMod.status, 304);

      // SPA fallback for extension-less HTML route.
      const spa = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/dashboard/settings',
        headers: { Accept: 'text/html' },
      });
      assert.equal(spa.status, 200);
      assert.ok(spa.body.toString('utf8').includes('SPA Home'));

      // Immutable cache header for hashed assets.
      const asset = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/assets/app.abcdef12.js',
      });
      assert.equal(asset.status, 200);
      assert.ok(String(asset.headers['cache-control']).includes('immutable'));

      // Single-range 206.
      const range = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/assets/app.abcdef12.js',
        headers: { Range: 'bytes=0-6' },
      });
      assert.equal(range.status, 206);
      assert.equal(range.body.toString('utf8'), 'console');

      // Missing asset returns custom 404.html (NOT SPA fallback because it has an extension).
      const missingAsset = await httpGet({
        port: proxyPort,
        host: 'site.example.com',
        path: '/missing.js',
      });
      assert.equal(missingAsset.status, 404);
      assert.ok(missingAsset.body.toString('utf8').includes('Custom Not Found'));

      // Security blocks: manifest, dotfiles, traversal, symlink escape.
      assert.equal((await httpGet({ port: proxyPort, host: 'site.example.com', path: '/.meowdeploy-release.json' })).status, 404);
      assert.equal((await httpGet({ port: proxyPort, host: 'site.example.com', path: '/.env' })).status, 404);
      assert.equal((await httpGet({ port: proxyPort, host: 'site.example.com', path: '/%2e%2e/secret-outside.txt' })).status, 404);
      assert.equal((await httpGet({ port: proxyPort, host: 'site.example.com', path: '/escape.txt' })).status, 404);
    } finally {
      await proxy.stop(100);
    }
  });

  it('supports optional unprivileged TLS listener with live atomic SNI reload', async () => {
    const cert1 = generateSelfSignedCert('a.example.test');
    const cert2 = generateSelfSignedCert('b.example.test');

    const backend = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('tls-ok');
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = (backend.address() as net.AddressInfo).port;

    const proxy = new IngressProxyServer({
      port: 0,
      tlsPort: 0,
    });
    const status = await proxy.start();
    const tlsPort = status.tlsAddress!.port;
    assert.equal(status.tlsBound, true);
    assert.equal(status.httpsEnabled, true);

    proxy.reloadRoutes([
      {
        id: 't1',
        applicationId: 'app-t',
        hostname: 'a.example.test',
        isWildcard: false,
        kind: 'proxy',
        targets: [{ host: '127.0.0.1', port: backendPort }],
      },
      {
        id: 't2',
        applicationId: 'app-t',
        hostname: 'b.example.test',
        isWildcard: false,
        kind: 'proxy',
        targets: [{ host: '127.0.0.1', port: backendPort }],
      },
    ]);

    try {
      // Load cert1 initially.
      const load1 = proxy.reloadCertificates([
        { hostname: 'a.example.test', isWildcard: false, ...cert1 },
      ]);
      assert.equal(load1.loaded, 1);

      const resA = await new Promise<string>((resolve, reject) => {
        const req = https.request(
          {
            host: '127.0.0.1',
            port: tlsPort,
            servername: 'a.example.test',
            headers: { Host: 'a.example.test' },
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(resA, 'tls-ok');

      // Live reload adding cert2 + rejecting malformed cert3 without breaking cert1.
      const load2 = proxy.reloadCertificates([
        { hostname: 'a.example.test', isWildcard: false, ...cert1 },
        { hostname: 'b.example.test', isWildcard: false, ...cert2 },
        { hostname: 'bad.example.test', isWildcard: false, certPem: 'nope', keyPem: 'nope' },
      ]);
      assert.equal(load2.loaded, 2);
      assert.equal(load2.rejected.length, 1);
      assert.equal(proxy.getStatus().certificateCount, 2);
    } finally {
      await proxy.stop(100);
      await new Promise<void>((r) => backend.close(() => r()));
    }
  });

  it('detects external proxies read-only and blocks config injection when rendering snippets', () => {
    const report = detectExternalProxies({ envPath: '' });
    assert.equal(report.privilegedPortsAvailable, false);
    assert.equal(report.adapters.length, 3);
    for (const adapter of report.adapters) {
      assert.equal(adapter.installed, false);
      assert.equal(adapter.status, 'UNSUPPORTED');
    }

    const caddy = renderExternalProxyConfig('caddy', {
      hostname: 'app.example.com',
      upstreamHost: '127.0.0.1',
      upstreamPort: 8080,
      tlsEmail: 'ops@example.com',
    });
    assert.ok(caddy.includes('reverse_proxy http://127.0.0.1:8080'));
    assert.ok(caddy.includes('tls ops@example.com'));

    const nginx = renderExternalProxyConfig('nginx', {
      hostname: '*.example.com',
      upstreamHost: '127.0.0.1',
      upstreamPort: 8080,
    });
    assert.ok(nginx.includes('server_name *.example.com;'));
    assert.ok(nginx.includes('proxy_pass http://127.0.0.1:8080;'));

    const traefik = renderExternalProxyConfig('traefik', {
      hostname: 'app.example.com',
      upstreamHost: '127.0.0.1',
      upstreamPort: 8080,
    });
    assert.ok(traefik.includes('Host(`app.example.com`)'));

    // Config injection must throw.
    assert.throws(() =>
      renderExternalProxyConfig('nginx', {
        hostname: 'evil.com; include /etc/shadow',
        upstreamHost: '127.0.0.1',
        upstreamPort: 8080,
      }),
    );
  });
});
