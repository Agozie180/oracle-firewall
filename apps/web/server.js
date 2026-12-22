#!/usr/bin/env node
'use strict';

/**
 * Oracle firewall demo server.
 *
 *   node apps/web/server.js
 *   PORT=4173 HOST=127.0.0.1 node apps/web/server.js
 *
 * Zero npm dependencies. Serves the static dashboard in apps/web/public and
 * two JSON endpoints:
 *   GET /api/report  - evidence compiled from the committed evidence/ files
 *   GET /api/live    - read-only live reads from Stellar testnet RPC/Horizon
 *                      and mainnet Horizon (add ?refresh=1 to bypass cache)
 *   GET /api/health  - liveness probe
 *
 * Env:
 *   PORT           listen port (default 4173)
 *   HOST           listen host (default 127.0.0.1)
 *   LIVE_CHECKS=0  disable outgoing live chain reads (returns disabled:true)
 *   LIVE_CACHE_MS  live-read cache window in milliseconds (default 20000)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { getReport, ROOT } = require('./lib/report');
const { checkLive } = require('./lib/live');

const PUBLIC_DIR = path.join(__dirname, 'public');
const LOGO_PATH = path.join(ROOT, 'docs', 'assets', 'logo.svg');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-resource-policy': 'same-origin',
};

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

function sendFile(res, filePath, cacheControl = 'no-cache') {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': cacheControl,
      ...SECURITY_HEADERS,
    });
    res.end(data);
  });
}

function resolveStatic(urlPath) {
  if (urlPath === '/' || urlPath === '/index.html') return path.join(PUBLIC_DIR, 'index.html');
  if (urlPath === '/assets/logo.svg') return LOGO_PATH;
  if (urlPath === '/favicon.ico') return LOGO_PATH;
  const safe = /^\/[A-Za-z0-9._/-]+$/.test(urlPath) && !urlPath.includes('..') && !urlPath.includes('//');
  if (!safe) return null;
  // A file URL must not end in a slash: `/app.js/` is not `/app.js`.
  if (urlPath.endsWith('/')) return null;
  const abs = path.resolve(PUBLIC_DIR, `.${urlPath}`);
  if (!abs.startsWith(PUBLIC_DIR + path.sep)) return null;
  // Windows and macOS filesystems are case-insensitive. Walk the real directory
  // entries so `/APP.JS` or `/Assets/logo.svg` cannot resolve to a file either.
  const parts = path.relative(PUBLIC_DIR, abs).split(path.sep);
  let dir = PUBLIC_DIR;
  for (let i = 0; i < parts.length; i++) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return null;
    }
    if (!entries.includes(parts[i])) return null;
    dir = path.join(dir, parts[i]);
  }
  return abs;
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        // Malformed percent-encoding is a client error, not a server failure.
        sendJson(res, 400, { error: 'invalid_path' });
        return;
      }

      if (pathname === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'oracle-firewall-web', time: new Date().toISOString() });
        return;
      }

      if (pathname === '/api/report') {
        const report = getReport();
        sendJson(res, 200, report);
        return;
      }

      if (pathname === '/api/live') {
        const refresh = url.searchParams.get('refresh') === '1';
        const live = await checkLive({ force: refresh });
        sendJson(res, 200, live);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'unknown_api_route' });
        return;
      }

      const filePath = resolveStatic(pathname);
      if (!filePath) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      if (req.method === 'HEAD') {
        fs.stat(filePath, (err, stat) => {
          if (err) {
            sendJson(res, 404, { error: 'not_found' });
            return;
          }
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            'content-type': MIME[ext] || 'application/octet-stream',
            'content-length': stat.size,
            'cache-control': 'no-cache',
            ...SECURITY_HEADERS,
          });
          res.end();
        });
        return;
      }
      sendFile(res, filePath);
    } catch (err) {
      console.error(`[web] request failed: ${req.method} ${req.url}: ${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    }
  });
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 4173);
  const HOST = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.error(`Invalid PORT: ${process.env.PORT}`);
    process.exit(1);
  }
  const server = createServer();
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Try: PORT=${PORT + 1} node apps/web/server.js`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log('Oracle firewall dashboard');
    console.log(`  local:   http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log('  source:  committed evidence in evidence/ + /api/live read-only chain reads');
    console.log('  stop:    Ctrl+C');
  });
}

module.exports = { createServer };
