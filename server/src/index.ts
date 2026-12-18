import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3001);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const TURN_URL = (process.env.TURN_URL || '').trim();
const TURN_USERNAME = (process.env.TURN_USERNAME || '').trim();
const TURN_CREDENTIAL = (process.env.TURN_CREDENTIAL || '').trim();

const MAX_P2P_SIZE = Number(process.env.MAX_P2P_SIZE || 2 * 1024 * 1024 * 1024); // 2GB
const MAX_RELAY_SIZE = Number(process.env.MAX_RELAY_SIZE || 100 * 1024 * 1024); // 100MB
const SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes inactivity
const RELAY_FILE_TTL_MS = 10 * 60 * 1000; // 10 minutes temp storage

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : ['*'];

const RELAY_DIR = path.join(os.tmpdir(), 'safira-qr-relay');
fs.mkdirSync(RELAY_DIR, { recursive: true });

interface RelayFileEntry {
  fileId: string;
  sessionId: string;
  name: string;
  mimeType: string;
  size: number;
  filePath: string;
  createdAt: number;
}

interface SessionRoom {
  sessionId: string;
  direction: 'receive' | 'send';
  receiver: WebSocket;
  receiverDevice: string;
  receiverIp: string;
  sender: WebSocket | null;
  senderDevice: string | null;
  accepted: boolean;
  relayMode: boolean;
  lastActivity: number;
  cleanupTimer?: NodeJS.Timeout | null;
  senderCleanupTimer?: NodeJS.Timeout | null;
  relayFiles: Map<string, RelayFileEntry>;
}

const sessions = new Map<string, SessionRoom>();

// Simple sliding-window rate limiter per IP
const ipHits = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(ip: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now > entry.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}

function getClientIp(req: http.IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function httpRateLimit(limit: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(`http:${ip}`, limit, windowMs)) {
      res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }
    next();
  };
}

function buildIceServers() {
  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  if (TURN_URL) {
    const turnEntry: { urls: string; username?: string; credential?: string } = { urls: TURN_URL };
    if (TURN_USERNAME) turnEntry.username = TURN_USERNAME;
    if (TURN_CREDENTIAL) turnEntry.credential = TURN_CREDENTIAL;
    iceServers.push(turnEntry);
  }
  return iceServers;
}

function deleteRelayFile(entry: RelayFileEntry) {
  try {
    if (fs.existsSync(entry.filePath)) {
      fs.unlinkSync(entry.filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

function cleanupSession(sessionId: string) {
  const room = sessions.get(sessionId);
  if (!room) return;
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  if (room.senderCleanupTimer) {
    clearTimeout(room.senderCleanupTimer);
    room.senderCleanupTimer = null;
  }
  for (const entry of room.relayFiles.values()) {
    deleteRelayFile(entry);
  }
  room.relayFiles.clear();
  sessions.delete(sessionId);
}

const app = express();
app.set('trust proxy', 1);
app.use(
  cors({
    origin: ALLOWED_ORIGINS.includes('*') ? true : ALLOWED_ORIGINS,
  })
);
app.use(express.json({ limit: '1mb' }));

// Health check
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'safira-qr-signaling',
    activeSessions: sessions.size,
    turnConfigured: Boolean(TURN_URL),
  });
});

// Client config (ICE servers + size limits)
function getLanIp(): string | null {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return null;
}

app.get('/api/qr-config', httpRateLimit(60, 60_000), (req, res) => {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '');
  let detectedBase = PUBLIC_URL || `${proto}://${host}`;
  if (!PUBLIC_URL && (host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    const lanIp = getLanIp();
    if (lanIp) detectedBase = `http://${lanIp}:${PORT}`;
  }
  res.json({
    publicUrl: detectedBase,
    iceServers: buildIceServers(),
    maxP2pSize: MAX_P2P_SIZE,
    maxRelaySize: MAX_RELAY_SIZE,
    turnEnabled: Boolean(TURN_URL),
  });
});

// QR SVG endpoint
app.get('/api/qr', httpRateLimit(60, 60_000), async (req, res) => {
  const text = String(req.query.text || '').trim();
  if (!text || text.length > 512) {
    res.status(400).json({ error: 'Invalid text parameter' });
    return;
  }
  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 2,
      width: 240,
      color: { dark: '#0A0D14', light: '#FFFFFF' },
    });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch {
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

const VAULT_ROOT = path.resolve(__dirname, '..', '..');
const DIST_ROOT = path.join(VAULT_ROOT, 'dist');
const PUBLIC_ROOT = path.join(VAULT_ROOT, 'public');
const ALLOWED_VAULT_ASSETS = new Set([
  'index.html',
  'qr-share.js',
  'qr-share.css',
  'sw.js',
  'manifest.json',
  'favicon.ico',
  'safira.ico',
  'icon-192.png',
  'icon-512.png',
  'pokesprite.min.css',
  'pokesprite.min.js',
  'pokesprite.png',
  'bg_snowy_mountain.jpg',
]);

// Serve built Vite bundle assets if present
app.use('/assets', express.static(path.join(DIST_ROOT, 'assets'), { maxAge: '7d' }));

// Serve main Safira Vault App at root / and allowlisted frontend assets
app.get('/', httpRateLimit(120, 60_000), (_req, res) => {
  const builtIndex = path.join(DIST_ROOT, 'index.html');
  if (fs.existsSync(builtIndex)) {
    res.sendFile(builtIndex);
    return;
  }
  const indexPath = path.join(VAULT_ROOT, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
    return;
  }
  res.status(404).send('Safira Vault index.html not found.');
});

app.get('/:assetName', (req, res, next) => {
  const assetName = String(req.params.assetName || '');
  if (!ALLOWED_VAULT_ASSETS.has(assetName)) {
    next();
    return;
  }
  const candidates = [
    path.join(DIST_ROOT, assetName),
    path.join(PUBLIC_ROOT, assetName),
    path.join(VAULT_ROOT, assetName),
  ];
  for (const assetPath of candidates) {
    if (fs.existsSync(assetPath)) {
      res.sendFile(assetPath);
      return;
    }
  }
  next();
});

// Standalone sender page
app.get('/s/:sessionId', httpRateLimit(60, 60_000), (req, res) => {
  const sessionId = String(req.params.sessionId || '');
  if (!sessionId || sessionId.length < 10 || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    res.status(400).send('Invalid share link.');
    return;
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'sender.html'));
});

// Relay upload endpoint (streams directly to temp disk without logging file contents)
app.post('/api/relay/:sessionId/upload', httpRateLimit(30, 60_000), (req, res) => {
  const sessionId = String(req.params.sessionId || '');
  const room = sessions.get(sessionId);

  if (!room || room.receiver.readyState !== WebSocket.OPEN) {
    res.status(404).json({ error: 'Session not found or expired.' });
    return;
  }
  if (!room.accepted) {
    res.status(403).json({ error: 'Receiver has not accepted this sender yet.' });
    return;
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_RELAY_SIZE) {
    res.status(413).json({ error: `File exceeds relay limit (${Math.round(MAX_RELAY_SIZE / (1024 * 1024))}MB).` });
    return;
  }

  const rawName = String(req.headers['x-file-name'] || 'file');
  let fileName = 'file';
  try {
    fileName = decodeURIComponent(rawName).replace(/[\r\n/\\]/g, '_').slice(0, 200) || 'file';
  } catch {
    fileName = rawName.replace(/[\r\n/\\]/g, '_').slice(0, 200) || 'file';
  }
  const mimeType = String(req.headers['x-file-type'] || 'application/octet-stream').slice(0, 120);
  const fileId = crypto.randomBytes(8).toString('hex');
  const tempPath = path.join(RELAY_DIR, `${sessionId}_${fileId}.bin`);

  const writeStream = fs.createWriteStream(tempPath);
  let receivedBytes = 0;
  let aborted = false;

  room.lastActivity = Date.now();

      req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    room.lastActivity = Date.now();
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_RELAY_SIZE) {
      aborted = true;
      writeStream.destroy();
      try { fs.unlinkSync(tempPath); } catch {}
      res.status(413).json({ error: `File exceeds relay limit (${Math.round(MAX_RELAY_SIZE / (1024 * 1024))}MB).` });
      req.destroy();
      return;
    }
    if (!writeStream.write(chunk)) {
      req.pause();
      writeStream.once('drain', () => req.resume());
    }
  });

  req.on('end', () => {
    if (aborted) return;
    writeStream.end(() => {
      const entry: RelayFileEntry = {
        fileId,
        sessionId,
        name: fileName,
        mimeType,
        size: receivedBytes,
        filePath: tempPath,
        createdAt: Date.now(),
      };
      room.relayFiles.set(fileId, entry);
      room.lastActivity = Date.now();

      const targetPeer = String(req.query.target || '') === 'sender' && room.direction === 'send'
        ? room.sender
        : room.receiver;

      sendJson(targetPeer, {
        type: 'relay-file-ready',
        fileId,
        name: fileName,
        mimeType,
        size: receivedBytes,
        downloadUrl: `/api/relay/${encodeURIComponent(sessionId)}/file/${encodeURIComponent(fileId)}`,
      });

      res.json({ success: true, fileId, size: receivedBytes });
    });
  });

  req.on('error', () => {
    if (aborted) return;
    aborted = true;
    writeStream.destroy();
    try { fs.unlinkSync(tempPath); } catch {}
    if (!res.headersSent) {
      res.status(500).json({ error: 'Relay upload failed.' });
    }
  });
});

// Relay download endpoint (auto-deletes temp file right after download completes)
app.get('/api/relay/:sessionId/file/:fileId', httpRateLimit(60, 60_000), (req, res) => {
  const sessionId = String(req.params.sessionId || '');
  const fileId = String(req.params.fileId || '');
  const room = sessions.get(sessionId);
  if (!room) {
    res.status(404).json({ error: 'Session expired or not found.' });
    return;
  }
  const entry = room.relayFiles.get(fileId);
  if (!entry || !fs.existsSync(entry.filePath)) {
    res.status(404).json({ error: 'File expired or already downloaded.' });
    return;
  }

  room.lastActivity = Date.now();
  res.setHeader('Content-Type', entry.mimeType || 'application/octet-stream');
  res.setHeader('Content-Length', String(entry.size));
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(entry.name)}`);

  const readStream = fs.createReadStream(entry.filePath);
  readStream.pipe(res);

  res.on('finish', () => {
    room.relayFiles.delete(fileId);
    deleteRelayFile(entry);
  });

  readStream.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to read relay file.' });
    }
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function sendJson(ws: WebSocket | null | undefined, data: Record<string, unknown>) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

wss.on('connection', (ws, req) => {
  const ip = getClientIp(req);
  if (!checkRateLimit(`ws-conn:${ip}`, 30, 60_000)) {
    sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many connections. Please wait a minute.' });
    ws.close(1008, 'Rate limited');
    return;
  }

  let boundSessionId: string | null = null;
  let role: 'receiver' | 'sender' | null = null;
  let msgCount = 0;
  let msgWindowReset = Date.now() + 10_000;

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now > msgWindowReset) {
      msgCount = 0;
      msgWindowReset = now + 10_000;
    }
    msgCount += 1;
    if (msgCount > 120) {
      sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Signaling rate limit exceeded.' });
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, { type: 'error', message: 'Invalid JSON' });
      return;
    }

    const type = String(msg.type || '');

    if (type === 'ping') {
      if (boundSessionId) {
        const r = sessions.get(boundSessionId);
        if (r) r.lastActivity = Date.now();
      }
      sendJson(ws, { type: 'pong' });
      return;
    }

    if (type === 'create-session') {
      const sessionId = String(msg.sessionId || '').trim();
      const deviceName = String(msg.deviceName || 'Safira Receiver').slice(0, 64);
      const direction: 'receive' | 'send' = msg.direction === 'send' ? 'send' : 'receive';

      if (sessionId.length < 10 || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
        sendJson(ws, { type: 'error', code: 'INVALID_SESSION', message: 'Session ID must be at least 10 characters.' });
        return;
      }

      const existing = sessions.get(sessionId);
      if (existing) {
        if (existing.cleanupTimer) {
          clearTimeout(existing.cleanupTimer);
          existing.cleanupTimer = null;
        }
        if (existing.receiver !== ws && existing.receiver.readyState === WebSocket.OPEN) {
          try { existing.receiver.close(); } catch {}
        }
        boundSessionId = sessionId;
        role = 'receiver';
        existing.direction = direction;
        existing.receiver = ws;
        existing.receiverDevice = deviceName;
        existing.lastActivity = Date.now();
        sendJson(ws, { type: 'session-created', sessionId, direction: existing.direction, resumed: true });
        if (existing.sender && existing.sender.readyState === WebSocket.OPEN && !existing.accepted) {
          sendJson(ws, { type: 'sender-joined', deviceName: existing.senderDevice || 'Sender' });
        }
        return;
      }

      // Limit active sessions per IP
      let ipSessionCount = 0;
      for (const r of sessions.values()) {
        if (r.receiverIp === ip) ipSessionCount += 1;
      }
      if (ipSessionCount >= 10) {
        sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many active sessions from this network.' });
        return;
      }

      boundSessionId = sessionId;
      role = 'receiver';
      sessions.set(sessionId, {
        sessionId,
        direction,
        receiver: ws,
        receiverDevice: deviceName,
        receiverIp: ip,
        sender: null,
        senderDevice: null,
        accepted: false,
        relayMode: false,
        lastActivity: Date.now(),
        cleanupTimer: null,
        senderCleanupTimer: null,
        relayFiles: new Map(),
      });

      sendJson(ws, { type: 'session-created', sessionId, direction });
      return;
    }

    if (type === 'join-session') {
      const sessionId = String(msg.sessionId || '').trim();
      const deviceName = String(msg.deviceName || 'Unknown Device').slice(0, 64);
      const room = sessions.get(sessionId);

      if (!room || (room.receiver.readyState !== WebSocket.OPEN && !room.cleanupTimer)) {
        sendJson(ws, {
          type: 'error',
          code: 'SESSION_EXPIRED',
          message: 'Session not found or expired. Ask the receiver to refresh their QR code.',
        });
        return;
      }

      if (room.senderCleanupTimer) {
        clearTimeout(room.senderCleanupTimer);
        room.senderCleanupTimer = null;
      }

      if (room.sender && room.sender !== ws && room.sender.readyState === WebSocket.OPEN) {
        try { room.sender.close(); } catch {}
      }

      boundSessionId = sessionId;
      role = 'sender';
      room.sender = ws;
      room.senderDevice = deviceName;
      room.lastActivity = Date.now();

      sendJson(ws, { type: 'joined-session', sessionId, direction: room.direction, receiverDevice: room.receiverDevice });
      if (room.accepted) {
        sendJson(ws, { type: 'sender-accepted', direction: room.direction });
        sendJson(room.receiver, { type: 'sender-reconnected', deviceName });
      } else {
        sendJson(room.receiver, { type: 'sender-joined', deviceName });
      }
      return;
    }

    if (!boundSessionId) return;
    const room = sessions.get(boundSessionId);
    if (!room) return;
    room.lastActivity = Date.now();

    if (type === 'accept-sender' && role === 'receiver') {
      room.accepted = true;
      sendJson(room.sender, { type: 'sender-accepted', direction: room.direction });
      return;
    }

    if (type === 'decline-sender' && role === 'receiver') {
      room.accepted = false;
      sendJson(room.sender, { type: 'sender-declined', message: 'Receiver declined the transfer.' });
      if (room.sender) {
        room.sender.close();
        room.sender = null;
        room.senderDevice = null;
      }
      return;
    }

    if (type === 'relay-mode' && room.accepted) {
      room.relayMode = true;
      const target = role === 'sender' ? room.receiver : room.sender;
      sendJson(target, { type: 'relay-mode', reason: String(msg.reason || 'Fallback active') });
      return;
    }

    if (type === 'offer' || type === 'answer' || type === 'ice-candidate' || type === 'file-cancel') {
      if (!room.accepted) {
        sendJson(ws, { type: 'error', message: 'Waiting for receiver acceptance.' });
        return;
      }
      const target = role === 'receiver' ? room.sender : room.receiver;
      sendJson(target, msg);
    }
  });

  ws.on('close', () => {
    if (!boundSessionId) return;
    const sid = boundSessionId;
    const room = sessions.get(sid);
    if (!room) return;

    if (role === 'receiver' && room.receiver === ws) {
      // Allow a 15-second grace period for mobile tab switch / proxy reconnect
      if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
      room.cleanupTimer = setTimeout(() => {
        const current = sessions.get(sid);
        if (current && current.receiver === ws) {
          sendJson(current.sender, { type: 'session-closed', message: 'Receiver closed the session.' });
          if (current.sender && current.sender.readyState === WebSocket.OPEN) {
            current.sender.close();
          }
          cleanupSession(sid);
        }
      }, 15_000);
    } else if (role === 'sender' && room.sender === ws) {
      // Allow a 45-second grace period for mobile OS photo pickers, lockscreens, or WS blips during transfers
      if (room.senderCleanupTimer) clearTimeout(room.senderCleanupTimer);
      room.senderCleanupTimer = setTimeout(() => {
        const current = sessions.get(sid);
        if (current && current.sender === ws) {
          if (Date.now() - current.lastActivity < 40_000) return;
          current.sender = null;
          current.senderDevice = null;
          current.senderCleanupTimer = null;
          sendJson(current.receiver, { type: 'sender-left' });
        }
      }, 45_000);
    }
  });
});

// Keep WebSockets alive through reverse proxies (Render 55s idle timeout)
setInterval(() => {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.ping(); } catch {}
    }
  }
}, 25_000);

// Periodic session expiry (15m inactivity) and relay temp-file expiry (10m)
setInterval(() => {
  const now = Date.now();
  for (const [sid, room] of sessions.entries()) {
    // Expire relay files older than 10 minutes
    for (const [fid, entry] of room.relayFiles.entries()) {
      if (now - entry.createdAt > RELAY_FILE_TTL_MS) {
        room.relayFiles.delete(fid);
        deleteRelayFile(entry);
      }
    }

    // Expire inactive sessions after 15 minutes
    if (now - room.lastActivity > SESSION_TTL_MS) {
      sendJson(room.receiver, {
        type: 'session-expired',
        code: 'SESSION_EXPIRED',
        message: 'Session expired after 15 minutes of inactivity. Tap Refresh QR to start a new one.',
      });
      sendJson(room.sender, {
        type: 'session-expired',
        code: 'SESSION_EXPIRED',
        message: 'Session expired after 15 minutes of inactivity.',
      });
      try { room.receiver.close(); } catch {}
      try { if (room.sender) room.sender.close(); } catch {}
      cleanupSession(sid);
    }
  }
}, 30_000);

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log(`Safira QR Signaling Server listening on http://localhost:${PORT}${lanIp ? ` (LAN: http://${lanIp}:${PORT})` : ''}`);
});
