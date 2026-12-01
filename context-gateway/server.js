import { createServer, request as httpRequest } from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DATA_DIR = process.env.CONTEXT_DATA_DIR || '/opt/context-gateway/data';
const VERIFY_URL = process.env.CONTEXT_VERIFY_URL || 'http://127.0.0.1:4004/verify-agent-context';
const VERIFY_SOCKET = process.env.CONTEXT_VERIFIER_SOCKET || '';
const VERIFY_TOKEN = process.env.CONTEXT_VERIFIER_TOKEN || '';
const PORT = Number(process.env.CONTEXT_PORT || 4001);
const BIND = process.env.CONTEXT_BIND || '127.0.0.1';
const MAX_CONTEXT_BYTES = Number(process.env.AGENT_CONTEXT_MAX_PROFILE_BYTES || 512 * 1024);
const MAX_PROFILES_META_BYTES = Number(process.env.AGENT_CONTEXT_MAX_PROFILES_META_BYTES || 16 * 1024);
const OWNER_QUOTA_BYTES = Number(process.env.AGENT_CONTEXT_OWNER_QUOTA_BYTES || 5 * 1024 * 1024);
const MAX_PROFILES_PER_OWNER = Number(process.env.AGENT_CONTEXT_MAX_PROFILES || 20);
const MAX_TOKENS_PER_OWNER = Number(process.env.AGENT_CONTEXT_MAX_TOKENS || 3);
const MAX_PROFILE_ID_LENGTH = 128;
const RESERVED_PROFILE_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_PER_MINUTE = Number(process.env.CONTEXT_RATE_LIMIT_PER_MINUTE || 300);
const CLIENT_IP_HEADER = /^[a-z0-9-]+$/i.test(process.env.CONTEXT_CLIENT_IP_HEADER || '')
  ? process.env.CONTEXT_CLIENT_IP_HEADER.toLowerCase()
  : '';
const rateBuckets = new Map();

mkdirSync(DATA_DIR, { recursive: true });

const TOKEN_MAP_PATH = join(DATA_DIR, 'agent-token-map.json');
const OWNER_DIR = join(DATA_DIR, 'owners');
mkdirSync(OWNER_DIR, { recursive: true });

function json(res, status, body, closeAfter = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (closeAfter) headers.Connection = 'close';
  res.writeHead(status, headers);
  res.end(JSON.stringify(body), closeAfter ? () => { res.socket?.destroy(); } : undefined);
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

function legacyTokenFile(token) {
  return join(DATA_DIR, Buffer.from(token).toString('base64url').slice(0, 32) + '.json');
}

function ownerPath(ownerId) {
  return join(OWNER_DIR, `${ownerId}.json`);
}

function safeReadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function atomicWriteJson(path, value) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function readTokenMap() {
  const parsed = safeReadJson(TOKEN_MAP_PATH, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeTokenMap(map) {
  atomicWriteJson(TOKEN_MAP_PATH, map);
}

function readOwner(ownerId) {
  const parsed = safeReadJson(ownerPath(ownerId), null);
  if (parsed && typeof parsed === 'object') {
    if (!parsed.contexts || typeof parsed.contexts !== 'object' || Array.isArray(parsed.contexts)) parsed.contexts = {};
    if (!Array.isArray(parsed.tokens)) parsed.tokens = [];
    return parsed;
  }
  return { ownerId, contexts: {}, profiles: null, tokens: [], updatedAt: null };
}

function writeOwner(ownerId, owner) {
  atomicWriteJson(ownerPath(ownerId), owner);
}

function contextBytes(contexts, profiles = null) {
  const contextsSize = Object.values(contexts || {}).reduce(
    (n, value) => n + Buffer.byteLength(String(value || ''), 'utf8'),
    0,
  );
  const profilesSize = profiles == null ? 0 : Buffer.byteLength(JSON.stringify(profiles), 'utf8');
  return contextsSize + profilesSize;
}

function isValidProfileId(profileId) {
  return (
    typeof profileId === 'string' &&
    profileId.length > 0 &&
    profileId.length <= MAX_PROFILE_ID_LENGTH &&
    !RESERVED_PROFILE_IDS.has(profileId) &&
    /^[a-zA-Z0-9_-]+$/.test(profileId)
  );
}

function decodeOwnerId(ownerId) {
  if (typeof ownerId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(ownerId)) return null;
  try {
    const buf = Buffer.from(ownerId, 'base64url');
    return buf.length === 16 && buf.toString('base64url') === ownerId ? buf : null;
  } catch {
    return null;
  }
}

async function verifyOwnerSignature({ ownerId, timestamp, signature, tokenHash, profileId, context }) {
  const ownerBytes = decodeOwnerId(ownerId);
  if (!ownerBytes) return { ok: false, status: 400, error: 'invalid_owner_id' };
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > TIMESTAMP_WINDOW_MS) {
    return { ok: false, status: 401, error: 'timestamp_outside_window' };
  }
  const contextHash = sha256Hex(context);
  if (!VERIFY_TOKEN) {
    return { ok: false, status: 503, error: 'verification_unavailable' };
  }
  const payload = {
    ownerId,
    timestamp,
    signature,
    tokenHash,
    profileId: profileId || 'default',
    contextHash,
  };
  try {
    const status = VERIFY_SOCKET
      ? await verifyOverSocket(payload)
      : await verifyOverHttp(payload);
    if (status >= 200 && status < 300) return { ok: true, ownerId, contextHash };
    if (status === 401 || status === 400) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
  } catch {}
  return { ok: false, status: 503, error: 'verification_unavailable' };
}

async function verifyOverHttp(payload) {
  const response = await fetch(VERIFY_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VERIFY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  return response.status;
}

function verifyOverSocket(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const request = httpRequest({
      socketPath: VERIFY_SOCKET,
      path: '/verify-agent-context',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VERIFY_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode || 503));
    });
    request.setTimeout(5000, () => request.destroy(new Error('verification_timeout')));
    request.on('error', reject);
    request.end(body);
  });
}

function requestIp(req) {
  const peer = String(req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  const supplied = CLIENT_IP_HEADER ? req.headers[CLIENT_IP_HEADER] : '';
  const candidate = Array.isArray(supplied) ? supplied[0] : String(supplied || '');
  return isIP(candidate.trim()) ? candidate.trim() : (isIP(peer) ? peer : 'unknown');
}

function rateCheck(req) {
  if (!Number.isFinite(RATE_LIMIT_PER_MINUTE) || RATE_LIMIT_PER_MINUTE <= 0) return true;
  const now = Date.now();
  const key = requestIp(req);
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= 60_000) {
    bucket = { startedAt: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 10_000) {
    for (const [candidate, value] of rateBuckets) {
      if (now - value.startedAt >= 60_000) rateBuckets.delete(candidate);
    }
    while (rateBuckets.size > 10_000) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
  }
  return bucket.count <= RATE_LIMIT_PER_MINUTE;
}

function rejectRateLimited(res) {
  res.setHeader('Retry-After', '60');
  json(res, 429, { error: 'rate_limited' });
}

function addSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function requireRateAllowance(req, res) {
  if (!rateCheck(req)) {
    rejectRateLimited(res);
    return false;
  }
  return true;
}

function authToken(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ') || auth.length < 20) return null;
  return auth.slice(7);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.pause();
        fail(new Error('payload_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', fail);
    req.on('close', () => {
      if (!req.complete) fail(new Error('request_aborted'));
    });
  });
}

async function readJsonObject(req, maxBytes, allowEmpty = false) {
  const body = await readBody(req, maxBytes);
  const data = allowEmpty && !body ? {} : JSON.parse(body);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('invalid_json');
  }
  return data;
}

async function handlePostContext(req, res, token, tokenHash) {
  let data;
  try {
    data = await readJsonObject(req, Math.max(MAX_CONTEXT_BYTES + MAX_PROFILES_META_BYTES + 4096, 32 * 1024));
  } catch (e) {
    if (e?.message === 'request_aborted') return;
    const tooLarge = e?.message === 'payload_too_large';
    const msg = tooLarge ? 'Payload too large' : 'Invalid JSON';
    json(res, tooLarge ? 413 : 400, { error: msg }, tooLarge);
    return;
  }

  if (!data.context || typeof data.context !== 'string') {
    json(res, 400, { error: 'Missing context field' });
    return;
  }
  if (Buffer.byteLength(data.context, 'utf8') > MAX_CONTEXT_BYTES) {
    json(res, 413, { error: 'Context too large' });
    return;
  }
  const profileId = data.profileId || 'default';
  if (!isValidProfileId(profileId)) {
    json(res, 400, { error: 'Invalid profileId — must be [a-zA-Z0-9_-]+' });
    return;
  }
  if (data.profiles !== undefined && data.profiles !== null) {
    if (typeof data.profiles !== 'object' && typeof data.profiles !== 'string') {
      json(res, 400, { error: 'Invalid profiles field' });
      return;
    }
    if (Buffer.byteLength(JSON.stringify(data.profiles), 'utf8') > MAX_PROFILES_META_BYTES) {
      json(res, 413, { error: 'Profiles metadata too large' });
      return;
    }
  }

  const proof = await verifyOwnerSignature({
    ownerId: data.ownerId,
    timestamp: Number(data.timestamp),
    signature: data.signature,
    tokenHash,
    profileId,
    context: data.context,
  });
  if (!proof.ok) {
    json(res, proof.status, { error: proof.error });
    return;
  }

  const ownerId = proof.ownerId;
  const tokenMap = readTokenMap();
  const existingMapping = Object.hasOwn(tokenMap, tokenHash) ? tokenMap[tokenHash] : null;
  if (existingMapping && existingMapping.ownerId !== ownerId) {
    json(res, 409, { error: 'token_owner_mismatch' });
    return;
  }

  const owner = readOwner(ownerId);
  const profiles = Object.keys(owner.contexts || {});
  if (!Object.hasOwn(owner.contexts, profileId) && profiles.length >= MAX_PROFILES_PER_OWNER) {
    json(res, 409, { error: 'profile_limit_exceeded', maxProfiles: MAX_PROFILES_PER_OWNER });
    return;
  }
  if (!owner.tokens.includes(tokenHash)) {
    if (owner.tokens.length >= MAX_TOKENS_PER_OWNER) {
      json(res, 409, { error: 'token_limit_exceeded', maxTokens: MAX_TOKENS_PER_OWNER });
      return;
    }
    owner.tokens.push(tokenHash);
  }

  const nextContexts = { ...owner.contexts, [profileId]: data.context };
  const nextProfiles = data.profiles || owner.profiles || null;
  const nextBytes = contextBytes(nextContexts, nextProfiles);
  if (nextBytes > OWNER_QUOTA_BYTES) {
    json(res, 413, { error: 'owner_quota_exceeded', ownerBytes: nextBytes, quotaBytes: OWNER_QUOTA_BYTES });
    return;
  }

  owner.contexts = nextContexts;
  owner.profiles = nextProfiles;
  owner.updatedAt = new Date().toISOString();
  owner.bytes = nextBytes;
  writeOwner(ownerId, owner);

  tokenMap[tokenHash] = { ownerId, createdAt: existingMapping?.createdAt || owner.updatedAt, updatedAt: owner.updatedAt };
  writeTokenMap(tokenMap);
  json(res, 200, { ok: true, ownerId, ownerBytes: nextBytes, quotaBytes: OWNER_QUOTA_BYTES });
}

function handleGetContext(req, res, token, tokenHash, url) {
  const tokenMap = readTokenMap();
  const mapping = Object.hasOwn(tokenMap, tokenHash) ? tokenMap[tokenHash] : null;
  if (!mapping?.ownerId) {
    // Backward compatibility for pre-owner-bound token-keyed files.
    const legacyPath = legacyTokenFile(token);
    if (!existsSync(legacyPath)) {
      json(res, 404, { error: 'No context found for this token' });
      return;
    }
    const stored = safeReadJson(legacyPath, null);
    if (!stored) {
      json(res, 404, { error: 'No context found for this token' });
      return;
    }
    json(res, 200, stored);
    return;
  }

  const owner = readOwner(mapping.ownerId);
  const requestedProfile = url.searchParams.get('profile');
  if (requestedProfile) {
    const ctx = Object.hasOwn(owner.contexts, requestedProfile) ? owner.contexts[requestedProfile] : null;
    if (!ctx) {
      json(res, 404, { error: `Profile "${requestedProfile}" not found`, available: Object.keys(owner.contexts) });
      return;
    }
    json(res, 200, { context: ctx, profileId: requestedProfile, profiles: owner.profiles, updatedAt: owner.updatedAt });
    return;
  }
  const defaultKey = Object.hasOwn(owner.contexts, 'default') ? 'default' : Object.keys(owner.contexts)[0];
  if (!defaultKey) {
    json(res, 404, { error: 'No context found for this token' });
    return;
  }
  json(res, 200, { context: owner.contexts[defaultKey] || '', profileId: defaultKey, profiles: owner.profiles, updatedAt: owner.updatedAt });
}

async function handleDeleteContext(req, res, tokenHash) {
  let data;
  try {
    data = await readJsonObject(req, 4096, true);
  } catch (e) {
    if (e?.message === 'request_aborted') return;
    const tooLarge = e?.message === 'payload_too_large';
    json(res, tooLarge ? 413 : 400, { error: tooLarge ? 'Payload too large' : 'Invalid JSON' }, tooLarge);
    return;
  }
  const profileId = data.profileId || 'default';
  if (!isValidProfileId(profileId)) {
    json(res, 400, { error: 'Invalid profileId — must be [a-zA-Z0-9_-]+' });
    return;
  }
  const initialMap = readTokenMap();
  const initialMapping = Object.hasOwn(initialMap, tokenHash) ? initialMap[tokenHash] : null;
  if (!initialMapping?.ownerId) {
    json(res, 200, { ok: true, deleted: false });
    return;
  }
  // Delete MUST sign an empty context so a captured POST upload signature
  // (which always signs non-empty context) can never be replayed to revoke a
  // token or delete an owner's contexts, while preserving the caller's signed
  // profileId for non-default profile revocations.
  const proof = await verifyOwnerSignature({
    ownerId: data.ownerId,
    timestamp: Number(data.timestamp),
    signature: data.signature,
    tokenHash,
    profileId,
    context: '',
  });
  if (!proof.ok || proof.ownerId !== initialMapping.ownerId) {
    json(res, proof.status || 401, { error: proof.error || 'unauthorized' });
    return;
  }
  // Re-read tokenMap after the async verification round-trip so concurrent
  // uploads/revocations from other requests are not overwritten.
  const tokenMap = readTokenMap();
  const mapping = Object.hasOwn(tokenMap, tokenHash) ? tokenMap[tokenHash] : null;
  if (!mapping?.ownerId || mapping.ownerId !== proof.ownerId) {
    json(res, 200, { ok: true, deleted: false });
    return;
  }
  const owner = readOwner(mapping.ownerId);
  owner.tokens = owner.tokens.filter(t => t !== tokenHash);
  delete tokenMap[tokenHash];
  if (owner.tokens.length === 0) {
    try { rmSync(ownerPath(mapping.ownerId), { force: true }); } catch {}
  } else {
    writeOwner(mapping.ownerId, owner);
  }
  writeTokenMap(tokenMap);
  json(res, 200, { ok: true, deleted: true });
}

const server = createServer((req, res) => {
  addSecurityHeaders(res);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const rawUrl = req.url || '/';
  let url;
  try {
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      throw new Error('Invalid request target');
    }
    url = new URL(rawUrl, 'http://localhost');
  } catch {
    json(res, 400, { error: 'Invalid request URL' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, { status: 'ok' });
    return;
  }

  if (!requireRateAllowance(req, res)) return;

  const token = authToken(req);
  if (!token) {
    json(res, 401, { error: 'Missing or invalid token' });
    return;
  }
  const tokenHash = sha256Hex(token);

  if (req.method === 'POST' && url.pathname === '/api/context') {
    void handlePostContext(req, res, token, tokenHash).catch(error => {
      console.error('Context upload failed:', error);
      if (!res.headersSent && !res.destroyed) json(res, 500, { error: 'request_failed' });
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/context') {
    handleGetContext(req, res, token, tokenHash, url);
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/api/context') {
    void handleDeleteContext(req, res, tokenHash).catch(error => {
      console.error('Context revocation failed:', error);
      if (!res.headersSent && !res.destroyed) json(res, 500, { error: 'request_failed' });
    });
    return;
  }

  json(res, 404, { error: 'Not found' });
});

server.headersTimeout = 5000;
server.requestTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxRequestsPerSocket = 100;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, BIND, () => {
    console.log(`Context gateway running on ${BIND}:${PORT}`);
  });
}

export {
  decodeOwnerId,
  server,
  sha256Hex,
  verifyOwnerSignature,
  requestIp,
};
