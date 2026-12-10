import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{4,12}$/;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function generateRoomCode(length = 6) {
  const bytes = crypto.randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

export function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name] || [];
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function atomicWriteJson(filePath, data) {
  const json = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmpPath, json, 'utf8');
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      await fs.writeFile(filePath, json, 'utf8');
      await fs.unlink(tmpPath).catch(() => {});
    } else {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}

function countStateQuestions(state) {
  if (!state || !Array.isArray(state.decks)) return 0;
  return state.decks.reduce(
    (sum, d) => sum + (Array.isArray(d?.questions) ? d.questions.length : 0),
    0
  );
}

function normalizeRoomState(roomCode, incoming, existing, options = {}) {
  const { clientId = '', allowEmptyOverwrite = false } = options;
  const prevRev = existing && typeof existing.revision === 'number' ? existing.revision : 0;
  const incomingRev = incoming && typeof incoming.revision === 'number' ? incoming.revision : 0;
  const nextRev = Math.max(prevRev, incomingRev) + 1;

  const existingCount = countStateQuestions(existing);
  const incomingCount = countStateQuestions(incoming);
  const blockEmptyOverwrite = existingCount > 0 && incomingCount === 0 && !allowEmptyOverwrite;

  const incomingSettings =
    incoming?.settings && typeof incoming.settings === 'object' ? incoming.settings : null;
  const existingSettings =
    existing?.settings && typeof existing.settings === 'object' ? existing.settings : {};

  return {
    roomCode,
    revision: nextRev,
    updatedAt: new Date().toISOString(),
    clientId:
      typeof clientId === 'string' && clientId
        ? clientId
        : typeof incoming?.clientId === 'string'
          ? incoming.clientId
          : '',
    explicitClear: Boolean(allowEmptyOverwrite && incomingCount === 0),
    activeDeckId: blockEmptyOverwrite
      ? existing?.activeDeckId || ''
      : typeof incoming?.activeDeckId === 'string'
        ? incoming.activeDeckId
        : existing?.activeDeckId || '',
    decks: blockEmptyOverwrite
      ? existing?.decks || []
      : Array.isArray(incoming?.decks)
        ? incoming.decks
        : existing?.decks || [],
    history: blockEmptyOverwrite
      ? existing?.history || []
      : Array.isArray(incoming?.history)
        ? incoming.history
        : existing?.history || [],
    currentDraw: blockEmptyOverwrite
      ? existing?.currentDraw || []
      : Array.isArray(incoming?.currentDraw)
        ? incoming.currentDraw
        : existing?.currentDraw || [],
    overlayOpen: blockEmptyOverwrite
      ? Boolean(existing?.overlayOpen)
      : typeof incoming?.overlayOpen === 'boolean'
        ? incoming.overlayOpen
        : Boolean(existing?.overlayOpen),
    settings: blockEmptyOverwrite
      ? existingSettings
      : incomingSettings || existingSettings,
  };
}

const PUBLIC_FIREBASE_KEYS = [
  'apiKey',
  'authDomain',
  'projectId',
  'storageBucket',
  'messagingSenderId',
  'appId',
  'measurementId',
];

function pickPublicFirebaseFields(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (!obj.apiKey || !obj.projectId) return null;
  const clean = {};
  for (const key of PUBLIC_FIREBASE_KEYS) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      clean[key] = obj[key].trim();
    }
  }
  return clean.apiKey && clean.projectId ? clean : null;
}

function parsePublicFirebaseConfig(rawInput) {
  if (!rawInput) return null;
  if (typeof rawInput === 'object') {
    return pickPublicFirebaseFields(rawInput);
  }
  const text = String(rawInput).trim();
  if (!text) return null;

  try {
    return pickPublicFirebaseFields(JSON.parse(text));
  } catch {
    // Fallback to JS snippet extraction (const firebaseConfig = { ... };)
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let objText = text.slice(start, end + 1);
  objText = objText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  objText = objText
    .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*(\\.[^'\\]*)*)'/g, '"$1"')
    .replace(/,\s*([}\]])/g, '$1');

  try {
    return pickPublicFirebaseFields(JSON.parse(objText));
  } catch {
    return null;
  }
}

export function createServer(options = {}) {
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data', 'rooms'));
  const publicFirebaseConfig = parsePublicFirebaseConfig(
    options.firebaseConfig ?? process.env.FIREBASE_CONFIG
  );
  const startTime = Date.now();
  const roomStreams = new Map(); // Map<string, Set<{ res, heartbeat }>>
  const writeQueues = new Map(); // Map<string, Promise>

  async function ensureDataDir() {
    await fs.mkdir(dataDir, { recursive: true });
  }

  function getRoomFilePath(roomCode) {
    const clean = String(roomCode || '').trim().toUpperCase();
    if (!ROOM_CODE_RE.test(clean)) {
      return null;
    }
    const target = path.resolve(dataDir, `${clean}.json`);
    if (!target.startsWith(dataDir + path.sep)) {
      return null;
    }
    return { clean, target };
  }

  async function readRoom(roomCode) {
    const info = getRoomFilePath(roomCode);
    if (!info) return null;
    try {
      const content = await fs.readFile(info.target, 'utf8');
      return JSON.parse(content);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  function enqueueRoomWrite(roomCode, taskFn) {
    const prev = writeQueues.get(roomCode) || Promise.resolve();
    const next = prev.then(taskFn, taskFn);
    writeQueues.set(roomCode, next.catch(() => {}));
    return next;
  }

  function sendSseEvent(res, eventName, data) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Ignore broken pipes; close handler cleans up
    }
  }

  function broadcastToRoom(roomCode, eventName, data) {
    const clients = roomStreams.get(roomCode);
    if (!clients) return;
    for (const client of clients) {
      sendSseEvent(client.res, eventName, data);
    }
  }

  function getOnlineCount(roomCode) {
    return roomStreams.get(roomCode)?.size || 0;
  }

  async function serveStatic(reqPath, res, method = 'GET') {
    let decoded;
    try {
      decoded = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (decoded.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const candidate = path.resolve(publicDir, relative);
    if (candidate !== publicDir && !candidate.startsWith(publicDir + path.sep)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let filePath = candidate;
    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
    } catch {
      // SPA fallback for non-file routes (not /api/ or static asset with extension)
      const ext = path.extname(relative);
      if (ext && ext !== '.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      filePath = path.join(publicDir, 'index.html');
    }

    try {
      const content = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const cacheControl = ext === '.html' || ext === '.js' || ext === '.css'
        ? 'no-cache'
        : 'public, max-age=3600';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
      });
      res.end(method === 'HEAD' ? undefined : content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = reqUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // CORS headers for optional local tooling / cross-origin checks
      if (pathname.startsWith('/api/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
      }

      if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        sendJson(res, 200, {
          ok: true,
          uptime: Math.floor((Date.now() - startTime) / 1000),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (pathname === '/api/server-info' && method === 'GET') {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : Number(process.env.PORT || 3000);
        const lanIps = getLanAddresses();
        sendJson(res, 200, {
          port,
          hostname: os.hostname(),
          lanIps,
          lanUrls: lanIps.map((ip) => `http://${ip}:${port}`),
          firebaseConfig: publicFirebaseConfig || null,
        });
        return;
      }

      if (pathname === '/api/rooms' && method === 'POST') {
        await ensureDataDir();
        const body = await readJsonBody(req);
        let code = typeof body.roomCode === 'string' ? body.roomCode.trim().toUpperCase() : '';
        if (code) {
          if (!ROOM_CODE_RE.test(code)) {
            sendJson(res, 400, { error: '房間代碼需為 4 至 12 碼英數字' });
            return;
          }
        } else {
          for (let attempt = 0; attempt < 10; attempt++) {
            const candidate = generateRoomCode(6);
            const exists = await readRoom(candidate);
            if (!exists) {
              code = candidate;
              break;
            }
          }
          if (!code) code = generateRoomCode(8);
        }

        const state = await enqueueRoomWrite(code, async () => {
          const existing = await readRoom(code);
          const initialPayload = body.state && typeof body.state === 'object' ? body.state : body;
          const reqClientId = typeof body.clientId === 'string' ? body.clientId : '';
          let nextState = existing;
          if (!existing) {
            nextState = normalizeRoomState(code, initialPayload, null, { clientId: reqClientId });
            const info = getRoomFilePath(code);
            await atomicWriteJson(info.target, nextState);
          } else if (countStateQuestions(existing) === 0 && countStateQuestions(initialPayload) > 0) {
            nextState = normalizeRoomState(code, initialPayload, existing, { clientId: reqClientId });
            const info = getRoomFilePath(code);
            await atomicWriteJson(info.target, nextState);
          }
          return nextState;
        });

        sendJson(res, 201, {
          roomCode: code,
          onlineCount: getOnlineCount(code),
          state,
        });
        return;
      }

      const streamMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/stream$/);
      if (streamMatch && method === 'GET') {
        const rawCode = decodeURIComponent(streamMatch[1]);
        const info = getRoomFilePath(rawCode);
        if (!info) {
          sendJson(res, 400, { error: '無效的房間代碼' });
          return;
        }
        const code = info.clean;
        const existing = await readRoom(code);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        let clients = roomStreams.get(code);
        if (!clients) {
          clients = new Set();
          roomStreams.set(code, clients);
        }

        const heartbeat = setInterval(() => {
          try {
            res.write(': heartbeat\n\n');
          } catch {
            // Cleaned up on close
          }
        }, 20000);
        heartbeat.unref?.();

        const clientEntry = { res, heartbeat };
        clients.add(clientEntry);

        sendSseEvent(res, 'connected', {
          roomCode: code,
          onlineCount: clients.size,
          state: existing,
        });
        broadcastToRoom(code, 'presence', {
          roomCode: code,
          onlineCount: clients.size,
        });

        req.on('close', () => {
          clearInterval(heartbeat);
          const set = roomStreams.get(code);
          if (set) {
            set.delete(clientEntry);
            if (set.size === 0) {
              roomStreams.delete(code);
            } else {
              broadcastToRoom(code, 'presence', {
                roomCode: code,
                onlineCount: set.size,
              });
            }
          }
        });
        return;
      }

      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (roomMatch) {
        const rawCode = decodeURIComponent(roomMatch[1]);
        const info = getRoomFilePath(rawCode);
        if (!info) {
          sendJson(res, 400, { error: '無效的房間代碼' });
          return;
        }
        const code = info.clean;

        if (method === 'GET') {
          const state = await readRoom(code);
          if (!state) {
            sendJson(res, 404, { error: '找不到此同步房間' });
            return;
          }
          sendJson(res, 200, {
            roomCode: code,
            onlineCount: getOnlineCount(code),
            state,
          });
          return;
        }

        if (method === 'PUT') {
          await ensureDataDir();
          const body = await readJsonBody(req);
          const incoming = body.state && typeof body.state === 'object' ? body.state : body;
          const reqClientId = typeof body.clientId === 'string' ? body.clientId : '';
          const allowEmptyOverwrite = Boolean(body.allowEmptyOverwrite);
          const nextState = await enqueueRoomWrite(code, async () => {
            const existing = await readRoom(code);
            const merged = normalizeRoomState(code, incoming, existing, {
              clientId: reqClientId,
              allowEmptyOverwrite,
            });
            await atomicWriteJson(info.target, merged);
            return merged;
          });

          broadcastToRoom(code, 'state', {
            roomCode: code,
            onlineCount: getOnlineCount(code),
            state: nextState,
          });

          sendJson(res, 200, {
            roomCode: code,
            onlineCount: getOnlineCount(code),
            state: nextState,
          });
          return;
        }
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API 路徑不存在' });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      await serveStatic(pathname, res, method);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || '伺服器內部錯誤' });
      } else {
        res.end();
      }
    }
  });

  server.closeAllStreams = () => {
    for (const [, clients] of roomStreams) {
      for (const client of clients) {
        clearInterval(client.heartbeat);
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
    }
    roomStreams.clear();
  };

  return server;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();

  server.listen(port, host, () => {
    const lanIps = getLanAddresses();
    console.log('====================================================');
    console.log('  抽題大師 QuickDraw Studio 伺服器已啟動');
    console.log(`  本機開啟: http://localhost:${port}`);
    for (const ip of lanIps) {
      console.log(`  手機/平板同 Wi-Fi 連線: http://${ip}:${port}`);
    }
    console.log('====================================================');
  });

  const shutdown = () => {
    server.closeAllStreams();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
