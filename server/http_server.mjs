// Hardened Zero-Vulnerability HTTP Server for PulseStream Stellar (Soroban Payroll, Escrow & Splits).
import { createServer } from 'node:http';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAtomicBpsSplit, computeLinearVesting } from '../public/engine/stream_math.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_PUBLIC = resolve(HERE, '..', 'public');
const DEFAULT_DEPLOY_FILE = resolve(HERE, '..', 'deployments', 'testnet.json');
const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_RPC_HOSTS = new Set(['soroban-testnet.stellar.org', 'horizon-testnet.stellar.org']);

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
});

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function validateStellarRpcUrl(rawUrl = 'https://soroban-testnet.stellar.org') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error('Malformed Stellar RPC URL');
  }
  if (parsed.protocol !== 'https:') throw new Error('Stellar RPC must use https:');
  if (parsed.username || parsed.password) throw new Error('Stellar RPC URL cannot embed credentials');
  if (parsed.port && parsed.port !== '443') throw new Error('Stellar RPC must use standard HTTPS port 443');
  if (parsed.search || parsed.hash) throw new Error('Stellar RPC URL cannot include query or hash fragments');
  if (parsed.pathname && parsed.pathname !== '/') throw new Error('Stellar RPC URL must point to root path');
  if (!ALLOWED_RPC_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host "${parsed.hostname}" is not an allowlisted Stellar Testnet RPC`);
  }
  return parsed.toString();
}

export function resolveStaticFile(publicRoot, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.startsWith('//')) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..') || decoded.startsWith('//')) {
    return null;
  }
  const cleanRel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.startsWith('/')) return null;

  const rootReal = realpathSync(publicRoot);
  const candidate = resolve(rootReal, cleanRel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) return null;
  if (!existsSync(candidate)) return null;
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const fileReal = realpathSync(candidate);
  if (!fileReal.startsWith(rootReal + sep)) return null;
  return fileReal;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      rejectBody(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(413, `Request payload exceeds ${maxBytes} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const parsed = raw ? JSON.parse(raw) : null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be a plain object');
          err.statusCode = 400;
          rejectBody(err);
          return;
        }
        resolveBody(parsed);
      } catch {
        const err = new Error('Malformed JSON payload');
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on('error', () => fail(400, 'Request stream error'));
  });
}

function guardApiPost(req, res) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.split(';')[0].trim() !== 'application/json') {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    req.resume();
    return false;
  }
  const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (sfs === 'cross-site') {
    sendJson(res, 403, { error: 'Cross-site POST blocked' });
    req.resume();
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const reqHost = String(req.headers.host || '').toLowerCase();
      if (!reqHost || originHost !== reqHost) {
        sendJson(res, 403, { error: 'Cross-origin POST blocked' });
        req.resume();
        return false;
      }
    } catch {
      sendJson(res, 403, { error: 'Malformed Origin header' });
      req.resume();
      return false;
    }
  }
  return true;
}

export function createAppServer({
  publicDir = DEFAULT_PUBLIC,
  deploymentPath = DEFAULT_DEPLOY_FILE,
  fetchImpl = fetch,
} = {}) {
  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      if (rawUrl.includes('\0') || rawUrl.includes('\\') || rawUrl.startsWith('//')) {
        return sendJson(res, 400, { error: 'Invalid request path' });
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL' });
      }
      const pathname = parsedUrl.pathname;

      if (pathname === '/api/health' && method === 'GET') {
        let contractId = null;
        if (existsSync(deploymentPath)) {
          try {
            contractId = JSON.parse(readFileSync(deploymentPath, 'utf8')).contractId || null;
          } catch {}
        }
        return sendJson(res, 200, {
          ok: true,
          app: 'PulseStream Stellar',
          network: 'Stellar Testnet',
          contractId,
        });
      }

      if (pathname === '/api/testnet/deployment' && method === 'GET') {
        const file = existsSync(deploymentPath) ? deploymentPath : join(publicDir, 'data', 'testnet.json');
        if (!existsSync(file)) return sendJson(res, 404, { error: 'Deployment proof not generated yet' });
        return sendJson(res, 200, JSON.parse(readFileSync(file, 'utf8')));
      }

      if (pathname === '/api/testnet/rpc-health' && method === 'GET') {
        const safeRpc = validateStellarRpcUrl('https://soroban-testnet.stellar.org');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const r = await fetchImpl(safeRpc, {
            method: 'POST',
            redirect: 'error',
            signal: controller.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
          });
          if (!r.ok) return sendJson(res, 502, { ok: false, error: `RPC HTTP ${r.status}` });
          const j = await r.json();
          return sendJson(res, 200, { ok: true, rpc: safeRpc, health: j.result || null });
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: String(err?.message || 'RPC unreachable').slice(0, 140) });
        } finally {
          clearTimeout(timer);
        }
      }

      if (pathname === '/api/simulate/split' && method === 'POST') {
        if (!guardApiPost(req, res)) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const code = err.statusCode || 400;
          if (code === 413) {
            sendJson(res, 413, { error: err.message }, { connection: 'close' });
            req.resume();
            return;
          }
          return sendJson(res, code, { error: err.message });
        }
        const out = computeAtomicBpsSplit(body.totalStroops, body.recipients);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (pathname === '/api/simulate/stream' && method === 'POST') {
        if (!guardApiPost(req, res)) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const code = err.statusCode || 400;
          if (code === 413) {
            sendJson(res, 413, { error: err.message }, { connection: 'close' });
            req.resume();
            return;
          }
          return sendJson(res, code, { error: err.message });
        }
        if (typeof body.totalStroops !== 'number' || !Number.isSafeInteger(body.totalStroops) || body.totalStroops <= 0) {
          return sendJson(res, 400, { error: 'totalStroops must be a positive integer' });
        }
        const withdrawn = body.withdrawnStroops === undefined ? 0 : body.withdrawnStroops;
        if (typeof withdrawn !== 'number' || !Number.isSafeInteger(withdrawn) || withdrawn < 0 || withdrawn > body.totalStroops) {
          return sendJson(res, 400, { error: 'withdrawnStroops must be an integer between 0 and totalStroops' });
        }
        const startSec = body.startSec === undefined ? 0 : body.startSec;
        const endSec = body.endSec === undefined ? startSec + 1 : body.endSec;
        const cliffSec = body.cliffSec === undefined ? startSec : body.cliffSec;
        const nowSec = body.nowSec === undefined ? startSec : body.nowSec;
        for (const [k, v] of [
          ['startSec', startSec],
          ['cliffSec', cliffSec],
          ['endSec', endSec],
          ['nowSec', nowSec],
        ]) {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            return sendJson(res, 400, { error: `${k} must be a finite number` });
          }
        }
        if (endSec <= startSec) {
          return sendJson(res, 400, { error: 'endSec must be greater than startSec' });
        }
        if (cliffSec < startSec || cliffSec > endSec) {
          return sendJson(res, 400, { error: 'cliffSec must satisfy startSec <= cliffSec <= endSec' });
        }
        const computed = computeLinearVesting({
          totalStroops: body.totalStroops,
          withdrawnStroops: withdrawn,
          startSec,
          cliffSec,
          endSec,
          nowSec,
        });
        if (!computed.conservationOk) {
          return sendJson(res, 400, { error: 'withdrawnStroops cannot exceed vested balance at nowSec' });
        }
        return sendJson(res, 200, { ok: true, state: computed });
      }

      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown API route' });
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });

      const filePath = resolveStaticFile(publicDir, pathname);
      if (!filePath) return sendJson(res, 404, { error: 'Not found' });
      const ext = extname(filePath).toLowerCase();
      const bytes = readFileSync(filePath);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'content-length': bytes.length,
        'cache-control': 'no-cache',
      });
      if (method === 'HEAD') res.end();
      else res.end(bytes);
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  return server;
}
