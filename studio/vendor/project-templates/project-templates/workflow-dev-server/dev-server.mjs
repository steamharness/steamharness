import { createServer } from 'node:http';

const portArgIndex = process.argv.indexOf('--port');
const rawPort = portArgIndex >= 0 ? Number(process.argv[portArgIndex + 1]) : Number(process.env.PORT ?? 4173);
const requestedPort = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 4173;

const startedAt = Date.now();
let requestCount = 0;

function clock() {
  return new Date().toTimeString().slice(0, 8);
}

function renderPage(port) {
  const uptimeSeconds = Math.floor((Date.now() - startedAt) / 1000);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SteamHarness Persistent Workflow Dev Server</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f7fb; color: #172033; }
    @media (prefers-color-scheme: dark) { body { background: #12151c; color: #e8eefc; } .card { background: #1a1f2b; border-color: #2c3447; } }
    .card { width: min(520px, calc(100vw - 32px)); padding: 28px; border-radius: 14px; background: #fff; border: 1px solid #dde3ef; box-shadow: 0 12px 32px rgba(15, 23, 42, .08); }
    .badge { display: inline-flex; align-items: center; gap: 8px; padding: 4px 10px; border-radius: 999px; background: rgba(16, 185, 129, .14); color: #059669; font-size: 12px; font-weight: 600; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #10b981; }
    h1 { margin: 14px 0 8px; font-size: 22px; }
    p { margin: 0 0 18px; line-height: 1.6; opacity: .82; font-size: 14px; }
    .metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 18px; }
    .metric { padding: 12px; border-radius: 10px; background: rgba(127, 127, 127, .08); }
    .metric small { display: block; font-size: 11px; opacity: .7; margin-bottom: 4px; }
    .metric strong { font-size: 16px; }
    button { border: 0; border-radius: 8px; padding: 10px 16px; background: #2563eb; color: #fff; font-size: 14px; font-weight: 500; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    pre { margin: 14px 0 0; padding: 12px; border-radius: 8px; background: rgba(127, 127, 127, .1); font-size: 12px; overflow: auto; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge"><span class="dot"></span>Persistent Workflow Running</span>
    <h1>Local Web Dev Server</h1>
    <p>此页面由 SteamHarness 持久运行 Workflow 启动并托管。点击下方按钮发送请求，可在 Workflow 展示区实时看到日志流。</p>
    <section class="metrics">
      <div class="metric"><small>Port</small><strong>:${port}</strong></div>
      <div class="metric"><small>Uptime</small><strong id="uptime">${uptimeSeconds}s</strong></div>
      <div class="metric"><small>Requests</small><strong id="requests">${requestCount}</strong></div>
    </section>
    <button id="ping" type="button">发送测试请求 (/api/ping)</button>
    <pre id="result">点击按钮触发实时日志…</pre>
  </main>
  <script>
    document.getElementById('ping').addEventListener('click', async () => {
      const res = await fetch('/api/ping');
      const data = await res.json();
      document.getElementById('uptime').textContent = data.uptimeSeconds + 's';
      document.getElementById('requests').textContent = String(data.requests);
      document.getElementById('result').textContent = JSON.stringify(data, null, 2);
    });
  </script>
</body>
</html>`;
}

const server = createServer((req, res) => {
  const start = Date.now();
  requestCount += 1;
  const address = server.address();
  const activePort = typeof address === 'object' && address ? address.port : requestedPort;
  const pathname = (req.url || '/').split('?')[0];

  if (pathname === '/api/ping') {
    const payload = {
      ok: true,
      port: activePort,
      requests: requestCount,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      timestamp: new Date().toISOString(),
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderPage(activePort));
  }

  const elapsed = Date.now() - start;
  console.log(`\u001b[36m[${clock()}]\u001b[0m ${req.method} ${req.url} \u001b[32m200\u001b[0m (${elapsed}ms) · total requests: ${requestCount}`);
});

server.on('error', error => {
  console.error(`\u001b[31m[${clock()}] Failed to bind port ${requestedPort}: ${error.message}\u001b[0m`);
  process.exit(1);
});

server.listen(requestedPort, '127.0.0.1', () => {
  const address = server.address();
  const activePort = typeof address === 'object' && address ? address.port : requestedPort;
  console.log(`\u001b[32m[${clock()}] Dev Server ready\u001b[0m`);
  console.log(`  ➜  Local:   \u001b[36mhttp://localhost:${activePort}/\u001b[0m`);
  console.log(`  ➜  Health:  http://localhost:${activePort}/api/ping`);
  console.log(`  ➜  PID:     ${process.pid} (running persistently until stopped)`);
});

const heartbeat = setInterval(() => {
  const uptime = Math.floor((Date.now() - startedAt) / 1000);
  console.log(`[${clock()}] heartbeat · uptime ${uptime}s · requests ${requestCount}`);
}, 3_000);

const shutdown = signal => {
  clearInterval(heartbeat);
  console.log(`\u001b[33m[${clock()}] Received ${signal}, shutting down dev server...\u001b[0m`);
  server.close(() => {
    console.log(`[${clock()}] Dev server stopped cleanly.`);
    process.exit(0);
  });
  server.closeAllConnections?.();
};

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
