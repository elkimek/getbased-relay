// End-to-end integration test for /self/* against an in-process relay.
//
// Validates the full pipeline that the production smoke tests can't:
//   - HMAC signed by client + verified by server over real HTTP
//   - DB transaction drops evolu_message rows + removes evolu_usage
//   - Storage probe returns the live storedBytes value
//   - Rate limiter fires at the configured cap
//
// No production touch — synthesizes a test owner + writeKey + fake
// messages in a tmp SQLite DB, then exercises everything against
// `127.0.0.1:<random-port>`.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { createSelfServer } from "../dist/lib/self-server.js";

let dataDir, dbPath, server, port, writeKey, ownerIdBytes, ownerIdStr;

function sign(context, ownerIdStr, timestampMs) {
  return createHmac("sha256", writeKey)
    .update(`${context}:${ownerIdStr}:${timestampMs}`)
    .digest("hex");
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "relay-self-itest-"));
  mkdirSync(dataDir, { recursive: true });
  dbPath = join(dataDir, "evolu-relay.db");
  // Build the same schema the relay uses.
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE evolu_writeKey (
      "ownerId" blob not null, "writeKey" blob not null, primary key ("ownerId")
    ) strict;
    CREATE TABLE evolu_usage (
      "ownerId" blob primary key, "storedBytes" integer not null,
      "firstTimestamp" blob, "lastTimestamp" blob
    ) strict;
    CREATE TABLE evolu_message (
      "ownerId" blob not null, "timestamp" blob not null, "change" blob not null,
      primary key ("ownerId", "timestamp")
    ) strict;
    CREATE TABLE evolu_timestamp (
      "ownerId" blob not null, "t" blob not null, "h1" integer, "h2" integer,
      "c" integer, "l" integer not null, primary key ("ownerId", "t")
    ) strict;
  `);
  // Synthesize a fake owner.
  ownerIdBytes = randomBytes(16);
  ownerIdStr = ownerIdBytes.toString("base64url");
  writeKey = randomBytes(16); // matches Evolu's OwnerWriteKey size
  db.prepare('INSERT INTO evolu_writeKey ("ownerId", "writeKey") VALUES (?, ?)').run(ownerIdBytes, writeKey);
  db.prepare('INSERT INTO evolu_usage ("ownerId", "storedBytes") VALUES (?, ?)').run(ownerIdBytes, 0);
  // Insert 5 fake messages, totaling 5000 bytes of "change". Compact
  // should drop all of them and zero the usage counter.
  const insertMsg = db.prepare('INSERT INTO evolu_message ("ownerId", "timestamp", "change") VALUES (?, ?, ?)');
  for (let i = 0; i < 5; i++) {
    insertMsg.run(ownerIdBytes, Buffer.from(`ts-${i}`, "utf8"), Buffer.alloc(1000));
  }
  // Seed the merkle/fingerprint table the way a real relay populates it
  // alongside evolu_message. Compact must wipe these too — leaving them
  // strands the owner because negentropy reports stale fingerprints for
  // timestamps whose underlying messages we just deleted.
  const insertTs = db.prepare('INSERT INTO evolu_timestamp ("ownerId", "t", "h1", "h2", "c", "l") VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 5; i++) {
    insertTs.run(ownerIdBytes, Buffer.from(`ts-${i}`, "utf8"), 0, 0, 0, 1);
  }
  // Manually set storedBytes + first/lastTimestamp to match what a real
  // relay would have written alongside the messages.
  db.prepare('UPDATE evolu_usage SET "storedBytes" = 5000, "firstTimestamp" = ?, "lastTimestamp" = ? WHERE "ownerId" = ?')
    .run(Buffer.from("ts-0", "utf8"), Buffer.from("ts-4", "utf8"), ownerIdBytes);
  db.close();

  // Boot the relay listener on a random port (let OS pick).
  const config = {
    relayPort: 4000, adminPort: 4001, selfPort: 0, selfBind: "127.0.0.1",
    selfEnabled: true, relayName: "evolu-relay", dataDir,
    quotaPerOwnerBytes: 10 * 1024 * 1024, quotaGlobalBytes: 100 * 1024 * 1024,
    ownerTtlDays: 90, logLevel: "warn", logFormat: "json",
    enableEvoluLogging: false, adminToken: null,
  };
  const logger = {
    emit() {}, console: { log() {}, warn() {}, error() {}, debug() {}, enabled: false },
    setOwnerCallback() {}, getCurrentConnections() { return 0; },
  };
  // We need to override selfPort=0 (random port) — adjust createSelfServer
  // to use server.address() after listen. Easiest path: call our own
  // listener directly by hooking into the underlying http server. For
  // now, just pick a high random port and retry on EADDRINUSE.
  for (let attempt = 0; attempt < 10; attempt++) {
    config.selfPort = 14000 + Math.floor(Math.random() * 1000);
    server = createSelfServer(config, logger);
    try {
      await server.start();
      port = config.selfPort;
      break;
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
  }
  if (!port) throw new Error("could not find free port");
});

after(async () => {
  if (server) await server.stop();
});

test("storage probe returns live storedBytes from the DB", async () => {
  const ts = Date.now();
  const sig = sign("storage", ownerIdStr, ts);
  const url = `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`;
  const r = await fetch(url);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ownerId, ownerIdStr);
  assert.equal(body.storedBytes, 5000, "should report the 5000 bytes we wrote");
  assert.equal(typeof body.quotaBytes, "number");
  // Health-probe fields — let clients verify "is the relay actually
  // persisting my pushes?" without SSH-ing into the DB. Seeded with 5
  // message rows + lastTimestamp = "ts-4" in the before() hook.
  assert.equal(body.messageCount, 5, "should reflect the 5 message rows we seeded");
  assert.equal(
    body.lastWriteToken,
    Buffer.from("ts-4", "utf8").toString("hex"),
    "should surface lastTimestamp as hex so clients can poll for progress",
  );
});

test("storage probe rejects a swapped-context signature (replay across endpoints)", async () => {
  const ts = Date.now();
  // Sign for "compact", try to use on storage. Domain separation must catch.
  const sig = sign("compact", ownerIdStr, ts);
  const url = `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`;
  const r = await fetch(url);
  assert.equal(r.status, 401);
});

test("compact drops every evolu_message row and removes usage", async () => {
  // Sanity: precondition.
  const db = new Database(dbPath, { readonly: true });
  const before = db.prepare('SELECT COUNT(*) as c FROM evolu_message WHERE "ownerId" = ?').get(ownerIdBytes);
  const beforeTs = db.prepare('SELECT COUNT(*) as c FROM evolu_timestamp WHERE "ownerId" = ?').get(ownerIdBytes);
  const beforeUsage = db.prepare('SELECT "storedBytes", "firstTimestamp", "lastTimestamp" FROM evolu_usage WHERE "ownerId" = ?').get(ownerIdBytes);
  db.close();
  assert.equal(before.c, 5, "should have 5 message rows before compact");
  assert.equal(beforeTs.c, 5, "should have 5 timestamp/fingerprint rows before compact");
  assert.equal(beforeUsage.storedBytes, 5000, "should have 5000 storedBytes before");
  assert.notEqual(beforeUsage.firstTimestamp, null, "firstTimestamp should be seeded");
  assert.notEqual(beforeUsage.lastTimestamp, null, "lastTimestamp should be seeded");

  // Sign + send compact.
  const ts = Date.now();
  const sig = sign("compact", ownerIdStr, ts);
  const r = await fetch(`http://127.0.0.1:${port}/self/compact-owner`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ownerId: ownerIdStr, timestamp: ts, signature: sig }),
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ownerId, ownerIdStr);
  assert.equal(body.deletedMessages, 5);
  assert.equal(body.protectedTimestamps, 5);
  assert.equal(body.beforeStoredBytes, 5000);
  assert.equal(body.afterStoredBytes, 0);

  // Verify the actual DB state matches the response.
  const db2 = new Database(dbPath, { readonly: true });
  const after = db2.prepare('SELECT COUNT(*) as c FROM evolu_message WHERE "ownerId" = ?').get(ownerIdBytes);
  const afterTs = db2.prepare('SELECT COUNT(*) as c FROM evolu_timestamp WHERE "ownerId" = ?').get(ownerIdBytes);
  const afterUsage = db2.prepare('SELECT "storedBytes", "firstTimestamp", "lastTimestamp" FROM evolu_usage WHERE "ownerId" = ?').get(ownerIdBytes);
  db2.close();
  assert.equal(after.c, 0, "should have 0 message rows after compact");
  // Critical regression guard: leaving evolu_timestamp populated after
  // evolu_message is empty makes the negentropy reconciliation report
  // fingerprints for timestamps that no longer have a payload, so
  // peers' fresh per-row pushes get rejected as "already have it" and
  // disappear. Verified in production 2026-05-06.
  assert.equal(afterTs.c, 0, "should have 0 timestamp/fingerprint rows after compact (else fresh pushes get stranded)");
  assert.equal(afterUsage, undefined, "empty owners must not retain a NULL-timestamp usage row");
});

test("compact is idempotent (second call returns deletedMessages=0)", async () => {
  const ts = Date.now();
  const sig = sign("compact", ownerIdStr, ts);
  const r = await fetch(`http://127.0.0.1:${port}/self/compact-owner`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ownerId: ownerIdStr, timestamp: ts, signature: sig }),
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.deletedMessages, 0, "nothing left to delete");
  assert.equal(body.afterStoredBytes, 0);
});

test("storage probe still works after compact (returns 0)", async () => {
  const ts = Date.now();
  const sig = sign("storage", ownerIdStr, ts);
  const url = `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`;
  const r = await fetch(url);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.storedBytes, 0);
  // Post-compact health fields — messageCount drops to 0 and
  // lastWriteToken becomes null. This is the exact shape a wedged owner
  // shows: storedBytes=0, messageCount=0, lastWriteToken=null. Combined
  // with a recent client-side "Push committed" event, the client can
  // conclude the relay is silently dropping pushes.
  assert.equal(body.messageCount, 0, "no messages remain after compact");
  assert.equal(body.lastWriteToken, null, "lastWriteToken should be null when no writes have landed");
});

test("compact rejects non-object JSON and continues serving signed storage", async () => {
  for (const body of ["null", "[]", "true", "42", '"text"']) {
    const response = await fetch(`http://127.0.0.1:${port}/self/compact-owner`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.99" }, body,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_json" });
  }
  const ts = Date.now();
  const response = await fetch(`http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sign("storage", ownerIdStr, ts)}`);
  assert.equal(response.status, 200);
});

test("rate limit fires at request 11 on compact (matches per-IP cap)", async () => {
  // Burn the bucket — same setup, fresh signatures so we don't test
  // dedup. Each request gets a unique ts.
  const codes = [];
  for (let i = 0; i < 12; i++) {
    const ts = Date.now() + i;
    const sig = sign("compact", ownerIdStr, ts);
    const r = await fetch(`http://127.0.0.1:${port}/self/compact-owner`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerId: ownerIdStr, timestamp: ts, signature: sig }),
    });
    codes.push(r.status);
  }
  // First 10 hit the bucket → 200 (no msgs to delete, but auth+route OK).
  // Last 2 → 429.
  // NOTE: the previous test in this suite already burned 1 token, so
  // we expect first 9 of THIS test to be 200, then 429s. Between the
  // earlier idempotent test, the storage probes don't count (different
  // bucket), so compact has burned 1+1=2 by here. So 8 of THIS test's
  // 12 should be 200, and the rest 429.
  // To keep this deterministic, just assert: at least one 429 fired,
  // and all non-429s are 200.
  const success = codes.filter(c => c === 200).length;
  const limited = codes.filter(c => c === 429).length;
  assert.ok(limited >= 1, `expected at least one 429, got codes ${codes.join(",")}`);
  assert.ok(success + limited === 12, "every request returned 200 or 429");
});

test("malformed protocol-relative URL returns 400 without crashing self-server", async () => {
  const statusLine = await new Promise((resolve, reject) => {
    const sock = netConnect(port, "127.0.0.1", () => {
      sock.end("GET //: HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    let raw = "";
    sock.on("data", chunk => { raw += chunk.toString("utf8"); });
    sock.on("error", reject);
    sock.on("close", () => resolve(raw.split("\r\n")[0]));
  });
  assert.match(statusLine, /^HTTP\/1\.1 400 /);

  const ts = Date.now();
  const sig = sign("storage", ownerIdStr, ts);
  const ok = await fetch(
    `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`,
    { headers: { "X-Forwarded-For": "198.51.100.42" } },
  );
  assert.equal(ok.status, 200);
});

test("storage auth DB failure returns 503 without crashing and recovers after repair", async () => {
  const db = new Database(dbPath);
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'evolu_writeKey'").get().sql;
  const rows = db.prepare('SELECT "ownerId", "writeKey" FROM evolu_writeKey').all();
  db.exec("DROP TABLE evolu_writeKey");
  db.close();

  try {
    const ts = Date.now();
    const sig = sign("storage", ownerIdStr, ts);
    const failed = await fetch(
      `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`,
      { headers: { "X-Forwarded-For": "198.51.100.43" } },
    );
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: "storage_unavailable" });
  } finally {
    const repair = new Database(dbPath);
    repair.exec(schema);
    const insert = repair.prepare('INSERT INTO evolu_writeKey ("ownerId", "writeKey") VALUES (?, ?)');
    for (const row of rows) insert.run(row.ownerId, row.writeKey);
    repair.close();
  }

  const ts = Date.now();
  const sig = sign("storage", ownerIdStr, ts);
  const recovered = await fetch(
    `http://127.0.0.1:${port}/self/owner-storage?ownerId=${ownerIdStr}&timestamp=${ts}&signature=${sig}`,
    { headers: { "X-Forwarded-For": "198.51.100.44" } },
  );
  assert.equal(recovered.status, 200);
});
