const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = path.resolve(__dirname);

// In-memory short-lived relay for TV/Emulator QR + 6-char Pairing Code login (90s TTL)
const tvSessions = new Map();
function pruneTvSessions() {
  const now = Date.now();
  for (const [k, v] of tvSessions.entries()) {
    if (now - v.createdAt > 90000) tvSessions.delete(k);
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function resolveFilePath(urlPath) {
  let reqPath;
  try {
    reqPath = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }

  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  }

  const candidate = path.resolve(ROOT, '.' + reqPath);
  if (candidate !== ROOT && !candidate.startsWith(ROOT + path.sep)) {
    return 'FORBIDDEN';
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }

  // Clean URL fallback (/terms-of-use -> /terms-of-use.html)
  if (!path.extname(candidate)) {
    const htmlCandidate = candidate + '.html';
    if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
      return htmlCandidate;
    }
  }

  return null;
}

const server = http.createServer((req, res) => {
  const reqUrl = req.url || '/';
  const cleanPathname = reqUrl.split('?')[0].replace(/\/+$/, '') || '/';

  if (cleanPathname === '/apk' || cleanPathname === '/tv') {
    res.writeHead(302, {
      Location: 'https://github.com/thevibecodersagar/versestreamapp/releases/latest/download/VerseStream.apk',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end();
    return;
  }

  if (cleanPathname === '/api/tv-session') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    pruneTvSessions();

    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 32768) req.destroy();
      });
      req.on('end', () => {
        try {
          const data = JSON.parse(raw || '{}');
          const sessionId = String(data.sessionId || '').trim();
          const pairCode = String(data.pairCode || '').trim().toUpperCase();
          const idToken = String(data.idToken || '').trim();
          const accessToken = String(data.accessToken || '').trim();
          if (!sessionId || !pairCode || (!idToken && !accessToken)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Missing sessionId, pairCode, or token' }));
            return;
          }
          tvSessions.set(sessionId, {
            pairCode,
            idToken,
            accessToken,
            email: String(data.email || ''),
            displayName: String(data.displayName || ''),
            createdAt: Date.now(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
      });
      return;
    }

    if (req.method === 'GET') {
      const parsed = new URL(reqUrl, 'http://localhost');
      const sessionId = (parsed.searchParams.get('session') || '').trim();
      const code = (parsed.searchParams.get('code') || '').trim().toUpperCase();
      const entry = tvSessions.get(sessionId);
      if (!entry || !code || entry.pairCode !== code) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'pending' }));
        return;
      }
      tvSessions.delete(sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'authenticated',
        idToken: entry.idToken,
        accessToken: entry.accessToken || '',
        email: entry.email,
        displayName: entry.displayName,
      }));
      return;
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Healthcheck endpoint for cloud platforms (Voroa / Render / Railway)
  if (req.url === '/health' || req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  const accept = String(req.headers.accept || '').toLowerCase();
  const isHomepage = cleanPathname === '/' || cleanPathname === '/index.html';
  const reqTarget = isHomepage && accept.includes('text/markdown') ? '/index.md' : (req.url || '/');
  let filePath = resolveFilePath(reqTarget);
  if (!filePath && !path.extname(cleanPathname)) {
    filePath = resolveFilePath(cleanPathname + '.html');
  }
  if (filePath === 'FORBIDDEN') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Access Denied');
    return;
  }

  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isApk = ext === '.apk';
    const isAsset = filePath.startsWith(path.join(ROOT, 'assets') + path.sep);

    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    };

    if (isHomepage) {
      headers['Link'] = '</llms.txt>; rel="llms-txt", </index.md>; rel="alternate"; type="text/markdown", </.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"';
      headers['Vary'] = 'Accept';
    }

    if (isApk) {
      headers['Content-Disposition'] = 'attachment';
      headers['Cache-Control'] = 'public, max-age=2592000, immutable';
    } else if (isAsset) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    } else if (ext === '.json') {
      headers['Cache-Control'] = 'public, max-age=300';
    } else {
      headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
    }

    const range = req.headers.range;
    if (range && req.method === 'GET') {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : stats.size - 1;
        if (start >= stats.size || end >= stats.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
          res.end();
          return;
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }

    headers['Content-Length'] = stats.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`VerseStream server listening on http://${HOST}:${PORT}`);
});

