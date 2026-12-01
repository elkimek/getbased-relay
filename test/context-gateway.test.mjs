import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server, verifierServer, requestIp, port, ownerId, writeKey, token, tokenHash, dataDir;
let verifierRequests = 0;
let verifierGate = null;

function sha256Hex(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

function signContext({ profileId = 'default', context, timestamp, tokenHash: hash = tokenHash }) {
  const contextHash = sha256Hex(context);
  return createHmac('sha256', writeKey)
    .update(`agent-context:${ownerId}:${timestamp}:${hash}:${profileId}:${contextHash}`)
    .digest('hex');
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'context-gateway-data-'));
  mkdirSync(dataDir, { recursive: true });
  const ownerBytes = randomBytes(16);
  ownerId = ownerBytes.toString('base64url');
  writeKey = randomBytes(32);

  token = 'a'.repeat(64);
  tokenHash = sha256Hex(token);
  port = 15000 + Math.floor(Math.random() * 1000);
  const verifierSocket = join(dataDir, 'verifier.sock');
  verifierServer = createServer((req, res) => {
    verifierRequests += 1;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (verifierGate && body.contextHash === sha256Hex('')) {
        await verifierGate();
      }
      const message = `agent-context:${body.ownerId}:${body.timestamp}:${body.tokenHash}:${body.profileId}:${body.contextHash}`;
      const expected = createHmac('sha256', writeKey).update(message).digest('hex');
      const ok = req.headers.authorization === 'Bearer verifier-test-token'
        && body.ownerId === ownerId
        && body.signature === expected;
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok }));
    });
  });
  await new Promise((resolve, reject) => {
    verifierServer.listen(verifierSocket, resolve);
    verifierServer.on('error', reject);
  });
  process.env.CONTEXT_DATA_DIR = dataDir;
  process.env.CONTEXT_VERIFIER_SOCKET = verifierSocket;
  process.env.CONTEXT_VERIFIER_TOKEN = 'verifier-test-token';
  process.env.CONTEXT_CLIENT_IP_HEADER = 'x-getbased-client-ip';
  process.env.CONTEXT_PORT = String(port);
  process.env.AGENT_CONTEXT_OWNER_QUOTA_BYTES = '2000';
  process.env.AGENT_CONTEXT_MAX_PROFILE_BYTES = '1000';
  process.env.AGENT_CONTEXT_MAX_PROFILES = '3';
  process.env.AGENT_CONTEXT_MAX_TOKENS = '2';
  ({ server, requestIp } = await import('../context-gateway/server.js?test=' + Date.now()));
  await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', resolve);
    server.on('error', reject);
  });
});

after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (verifierServer?.listening) await new Promise(resolve => verifierServer.close(resolve));
});

test('owner-bound context POST stores under owner, not raw token namespace', async () => {
  const profileId = 'p1';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'abc' } });
  const timestamp = Date.now();
  const signature = signContext({ profileId, context, timestamp });
  const post = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, timestamp, signature }),
  });
  assert.equal(post.status, 200);
  const postBody = await post.json();
  assert.equal(postBody.ownerId, ownerId);
  assert.equal(typeof postBody.ownerBytes, 'number');

  const get = await fetch(`http://127.0.0.1:${port}/api/context?profile=p1`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(get.status, 200);
  const body = await get.json();
  assert.equal(body.profileId, 'p1');
  assert.equal(body.context, context);
});

test('wrong owner signature is rejected and creates no token mapping', async () => {
  const badToken = 'b'.repeat(64);
  const profileId = 'bad';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'bad' } });
  const timestamp = Date.now();
  const wrongHash = sha256Hex(badToken);
  const signature = signContext({ profileId, context, timestamp, tokenHash: '0'.repeat(64) });
  assert.notEqual(wrongHash, '0'.repeat(64));
  const post = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, timestamp, signature }),
  });
  assert.equal(post.status, 401);

  const get = await fetch(`http://127.0.0.1:${port}/api/context`, {
    headers: { Authorization: `Bearer ${badToken}` },
  });
  assert.equal(get.status, 404);
});

test('owner token and profile limits are enforced', async () => {
  const token2 = 'c'.repeat(64);
  const token3 = 'd'.repeat(64);
  for (const [tok, profileId] of [[token2, 'p2']]) {
    const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: profileId } });
    const timestamp = Date.now();
    const signature = signContext({ profileId, context, timestamp, tokenHash: sha256Hex(tok) });
    const post = await fetch(`http://127.0.0.1:${port}/api/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId, profileId, context, timestamp, signature }),
    });
    assert.equal(post.status, 200);
  }

  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'p3' } });
  const timestamp = Date.now();
  const signature = signContext({ profileId: 'p3', context, timestamp, tokenHash: sha256Hex(token3) });
  const post = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token3}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId: 'p3', context, timestamp, signature }),
  });
  assert.equal(post.status, 409);
  const body = await post.json();
  assert.equal(body.error, 'token_limit_exceeded');

  const context2 = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'p3' } });
  const timestamp2 = Date.now();
  const signature2 = signContext({ profileId: 'p3', context: context2, timestamp: timestamp2, tokenHash: sha256Hex(token2) });
  const post2 = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token2}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId: 'p3', context: context2, timestamp: timestamp2, signature: signature2 }),
  });
  assert.equal(post2.status, 200);

  const context3 = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'p4' } });
  const timestamp3 = Date.now();
  const signature3 = signContext({ profileId: 'p4', context: context3, timestamp: timestamp3, tokenHash: sha256Hex(token2) });
  const post3 = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token2}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId: 'p4', context: context3, timestamp: timestamp3, signature: signature3 }),
  });
  assert.equal(post3.status, 409);
  const body3 = await post3.json();
  assert.equal(body3.error, 'profile_limit_exceeded');
});

test('context routes reject non-object JSON and continue serving health', async () => {
  const beforeRequests = verifierRequests;
  for (const method of ['POST', 'DELETE']) {
    for (const body of ['null', '[]', 'true', '42', '"text"']) {
      const response = await fetch(`http://127.0.0.1:${port}/api/context`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body,
      });
      assert.equal(response.status, 400);
    }
  }
  assert.equal(verifierRequests, beforeRequests);
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
});

test('JSON object fields cannot bypass owner proof for upload or revocation', async () => {
  const mapPath = join(dataDir, 'agent-token-map.json');
  const ownerFile = join(dataDir, 'owners', `${ownerId}.json`);
  const beforeMap = readFileSync(mapPath, 'utf8');
  const beforeOwner = readFileSync(ownerFile, 'utf8');
  const beforeRequests = verifierRequests;
  for (const method of ['POST', 'DELETE']) {
    const response = await fetch(`http://127.0.0.1:${port}/api/context`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerId, timestamp: Date.now(), profileId: 'p1', context: 'unauthorized',
        signature: '0'.repeat(64), ok: true, verified: true, isAdmin: true,
      }),
    });
    assert.equal(response.status, 401);
  }
  assert.equal(verifierRequests, beforeRequests + 2);
  assert.equal(readFileSync(mapPath, 'utf8'), beforeMap);
  assert.equal(readFileSync(ownerFile, 'utf8'), beforeOwner);
});

test('health endpoint works without token for docker healthchecks', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('rate-limit identity ignores X-Forwarded-For and validates the dedicated header', () => {
  const req = {
    socket: { remoteAddress: '::ffff:172.18.0.1' },
    headers: {
      'x-forwarded-for': '198.51.100.99',
      'x-getbased-client-ip': '203.0.113.7',
    },
  };
  assert.equal(requestIp(req), '203.0.113.7');
  req.headers['x-getbased-client-ip'] = '203.0.113.7, 198.51.100.1';
  assert.equal(requestIp(req), '172.18.0.1');
});

test('malformed legacy context file returns 404 instead of crashing server', async () => {
  const legacyToken = 'legacy-malformed-token';
  const legacyPath = join(dataDir, Buffer.from(legacyToken).toString('base64url').slice(0, 32) + '.json');
  writeFileSync(legacyPath, '{not-json');

  const res = await fetch(`http://127.0.0.1:${port}/api/context`, {
    headers: { Authorization: `Bearer ${legacyToken}` },
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'No context found for this token');

  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
});

test('write-key rotation is picked up by the verifier without restarting the gateway', async () => {
  const rotatedWriteKey = randomBytes(32);
  writeKey = rotatedWriteKey;

  const profileId = 'p1';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'rotated' } });
  const timestamp = Date.now();
  const signature = signContext({ profileId, context, timestamp });
  const res = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, timestamp, signature }),
  });
  assert.equal(res.status, 200);
});

test('malformed protocol-relative request URL returns 400 without crashing gateway', async () => {
  const statusLine = await new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1', () => {
      sock.end('GET //: HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    });
    let raw = '';
    sock.on('data', chunk => { raw += chunk.toString('utf8'); });
    sock.on('error', reject);
    sock.on('close', () => resolve(raw.split('\r\n')[0]));
  });
  assert.match(statusLine, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
});

test('POST upload signature cannot be replayed to DELETE /api/context', async () => {
  const profileId = 'p1';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'replay-guard' } });
  const timestamp = Date.now();
  const signature = signContext({ profileId, context, timestamp });
  const body = JSON.stringify({ ownerId, profileId, context, timestamp, signature });

  const upload = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(upload.status, 200);

  const replayedDelete = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(replayedDelete.status, 401);

  const stillThere = await fetch(`http://127.0.0.1:${port}/api/context?profile=p1`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(stillThere.status, 200);
});

test('Object.prototype keys and oversized profileIds are rejected', async () => {
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'proto-check' } });
  for (const badProfile of ['__proto__', 'constructor', 'prototype', 'a'.repeat(129)]) {
    const timestamp = Date.now();
    const signature = signContext({ profileId: badProfile, context, timestamp });
    const post = await fetch(`http://127.0.0.1:${port}/api/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId, profileId: badProfile, context, timestamp, signature }),
    });
    assert.equal(post.status, 400, `POST should reject profileId=${badProfile.slice(0, 20)}`);
  }
  for (const protoKey of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    const get = await fetch(`http://127.0.0.1:${port}/api/context?profile=${protoKey}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(get.status, 404, `GET should return 404 for prototype key ${protoKey}`);
  }
});

test('profiles metadata is bounded and counted toward owner quota', async () => {
  const profileId = 'p1';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'meta-cap' } });
  const timestamp = Date.now();
  const signature = signContext({ profileId, context, timestamp });

  const hugeProfiles = { data: 'x'.repeat(20 * 1024) };
  const tooBigMeta = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, profiles: hugeProfiles, timestamp, signature }),
  });
  assert.equal(tooBigMeta.status, 413);

  // OWNER_QUOTA_BYTES is 2000 in this suite; 1900 bytes of profiles metadata must trip owner quota.
  const quotaBustingProfiles = [{ id: 'p1', label: 'y'.repeat(1900) }];
  const quotaHit = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, profiles: quotaBustingProfiles, timestamp, signature }),
  });
  assert.equal(quotaHit.status, 413);
  assert.equal((await quotaHit.json()).error, 'owner_quota_exceeded');
});

test('concurrent POST during an in-flight DELETE is not lost in agent-token-map', async () => {
  const tokenToRevoke = 'c'.repeat(64); // registered as token2 in earlier test
  const newToken = 'e'.repeat(64);
  const newTokenHash = sha256Hex(newToken);
  let releaseDelete;
  let deleteEntered;
  const enteredPromise = new Promise(resolve => { deleteEntered = resolve; });
  const gatePromise = new Promise(resolve => { releaseDelete = resolve; });
  verifierGate = () => { deleteEntered(); return gatePromise; };

  try {
    const deleteTs = Date.now();
    const deleteSig = signContext({ profileId: 'default', context: '', timestamp: deleteTs, tokenHash: sha256Hex(tokenToRevoke) });
    const deletePromise = fetch(`http://127.0.0.1:${port}/api/context`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenToRevoke}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId, timestamp: deleteTs, signature: deleteSig }),
    });
    await enteredPromise;

    // While DELETE is awaiting the verifier, update an existing token via POST (writes tokenMap).
    const postTs = Date.now();
    const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'concurrent-update' } });
    const postSig = signContext({ profileId: 'p1', context, timestamp: postTs, tokenHash });
    // Also simulate another owner/token entry written into agent-token-map.json concurrently.
    const mapPath = join(dataDir, 'agent-token-map.json');
    const midMap = JSON.parse(readFileSync(mapPath, 'utf8'));
    midMap[newTokenHash] = { ownerId: Buffer.alloc(16, 9).toString('base64url'), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    writeFileSync(mapPath, JSON.stringify(midMap));

    const postRes = await fetch(`http://127.0.0.1:${port}/api/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId, profileId: 'p1', context, timestamp: postTs, signature: postSig }),
    });
    assert.equal(postRes.status, 200);

    releaseDelete();
    const deleteRes = await deletePromise;
    assert.equal(deleteRes.status, 200);
    assert.equal((await deleteRes.json()).deleted, true);

    const finalMap = JSON.parse(readFileSync(mapPath, 'utf8'));
    assert.equal(finalMap[sha256Hex(tokenToRevoke)], undefined, 'revoked token should be removed');
    assert.ok(finalMap[newTokenHash], 'concurrently added token mapping must not be overwritten');
    assert.ok(finalMap[tokenHash], 'existing token mapping must remain');
  } finally {
    verifierGate = null;
    releaseDelete?.();
  }
});

test('DELETE /api/context accepts non-default profileId signed over empty context', async () => {
  const nonDefaultToken = 'f'.repeat(64);
  const nonDefaultHash = sha256Hex(nonDefaultToken);
  const profileId = 'p2';
  const context = JSON.stringify({ encryptedContext: { version: 2, ciphertext: 'non-default-revoke' } });
  const uploadTs = Date.now();
  const uploadSig = signContext({ profileId, context, timestamp: uploadTs, tokenHash: nonDefaultHash });
  const upload = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${nonDefaultToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context, timestamp: uploadTs, signature: uploadSig }),
  });
  assert.equal(upload.status, 200);

  const revokeTs = Date.now();
  const revokeSig = signContext({ profileId, context: '', timestamp: revokeTs, tokenHash: nonDefaultHash });
  const revoke = await fetch(`http://127.0.0.1:${port}/api/context`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${nonDefaultToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerId, profileId, context: '', timestamp: revokeTs, signature: revokeSig }),
  });
  assert.equal(revoke.status, 200);
  assert.deepEqual(await revoke.json(), { ok: true, deleted: true });
});
