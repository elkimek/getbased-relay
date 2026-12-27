import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createAdminServer } from "../dist/lib/admin-server.js";
import { createQuotaChecker } from "../dist/lib/quota.js";
import { createMetrics } from "../dist/lib/metrics.js";
import { createOwnerTracker } from "../dist/lib/owner-tracker.js";
import { createLogger } from "../dist/lib/logger.js";
import { loadConfig } from "../dist/lib/config.js";
import { withOwnerWriteLock } from "../dist/lib/owner-write-lock.js";
import { ensureCompactionReplayTable } from "../dist/lib/compaction-replay.js";
import { runStartupChecks } from "../dist/lib/startup-check.js";

const logger = { emit() {} };
const ownerId = Buffer.alloc(16, 1).toString("base64url");

test("aggregate quota includes the proposed delta, exact limits, and current usage", () => {
  let usage = { totalStoredBytes: 990, ownerStoredBytes: 0 };
  const check = createQuotaChecker({ quotaPerOwnerBytes: 2000, quotaGlobalBytes: 1000 }, logger,
    { getQuotaUsage: () => usage });
  assert.equal(check(ownerId, 100), false);
  assert.equal(check(ownerId, 10), true);
  usage = { totalStoredBytes: 990, ownerStoredBytes: 90 };
  assert.equal(check(ownerId, 100), true, "requiredBytes is the owner's new total");
  usage = { totalStoredBytes: 1000, ownerStoredBytes: 90 };
  assert.equal(check(ownerId, 100), false, "a second admission observes the latest commit");
  const ownerCheck = createQuotaChecker({ quotaPerOwnerBytes: 100, quotaGlobalBytes: 1000 }, logger,
    { getQuotaUsage: () => ({ totalStoredBytes: 0, ownerStoredBytes: 0 }) });
  assert.equal(ownerCheck(ownerId, 100), true);
  assert.equal(ownerCheck(ownerId, 101), false);
});

test("quota reads fail closed instead of treating unavailable usage as zero", () => {
  const check = createQuotaChecker({ quotaPerOwnerBytes: 100, quotaGlobalBytes: 1000 }, logger,
    { getQuotaUsage() { throw new Error("database unavailable"); } });
  assert.equal(check(ownerId, 10), false);
});

test("metrics and owner activity use the same IDs; strict quota reads expose DB failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-metrics-"));
  const db = new Database(join(dir, "relay.db"));
  const metrics = createMetrics({ dataDir: dir, relayName: "relay" }, logger);
  const tracker = createOwnerTracker({ dataDir: dir, ownerTtlDays: 90 }, logger);
  try {
    assert.equal(metrics.isReady(), false);
    db.exec('CREATE TABLE evolu_usage (ownerId BLOB PRIMARY KEY, storedBytes INTEGER); CREATE TABLE evolu_timestamp (t BLOB); CREATE TABLE evolu_message (timestamp BLOB); CREATE TABLE evolu_writeKey (writeKey BLOB)');
    db.prepare("INSERT INTO evolu_usage VALUES (?, ?)").run(Buffer.from(ownerId, "base64url"), 90);
    db.prepare("INSERT INTO evolu_usage VALUES (?, ?)").run(Buffer.alloc(16, 2), 900);
    tracker.trackOwner(ownerId);
    assert.ok(tracker.getActivity()[metrics.getPerOwnerUsage()[0].ownerId]);
    assert.deepEqual(metrics.getQuotaUsage(ownerId), { totalStoredBytes: 990, ownerStoredBytes: 90 });
    assert.equal(metrics.isReady(), false, "Evolu tables alone cannot serve replay-protected writes");
    ensureCompactionReplayTable(db);
    assert.equal(metrics.isReady(), true);
    db.exec("DROP TABLE evolu_usage");
    assert.equal(metrics.isReady(), false);
    assert.throws(() => metrics.getQuotaUsage(ownerId));
  } finally { tracker.stop(); metrics.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("base64url aliases share the owner's write lock", async () => {
  const alias = ownerId.slice(0, -1) + "R";
  assert.deepEqual(Buffer.from(alias, "base64url"), Buffer.from(ownerId, "base64url"));
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = withOwnerWriteLock(ownerId, async () => { order.push("first"); await gate; order.push("released"); });
  const second = withOwnerWriteLock(alias, () => order.push("second"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["first"]);
  release(); await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "released", "second"]);
});

test("upstream scoped errors keep their level and subscription tracking stays active", () => {
  const messages = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { messages.push(JSON.parse(String(chunk))); return true; };
  try {
    const log = createLogger({ logLevel: "error", logFormat: "json", enableEvoluLogging: false });
    let seen;
    log.setOwnerCallback(id => { seen = id; });
    log.console.log("[relay]", "subscribe", { ownerId });
    assert.equal(seen, ownerId);
    log.console.child("sqlite").error(new Error("write failed"));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].level, "error");
    assert.equal(messages[0].args[0].message, "write failed");
    assert.deepEqual(messages[0].scope, ["sqlite"]);
  } finally { process.stderr.write = original; }
});

test("configuration rejects truncated integers and out-of-range ports", () => {
  const original = process.env.RELAY_PORT;
  try {
    for (const value of ["4000junk", "1.5", "-1", "65536", "", "9007199254740993"]) {
      process.env.RELAY_PORT = value;
      assert.throws(loadConfig, undefined, value);
    }
  } finally {
    if (original === undefined) delete process.env.RELAY_PORT;
    else process.env.RELAY_PORT = original;
  }
});

test("configuration validates LOG_LEVEL, LOG_FORMAT, and SELF_CLIENT_IP_HEADER", () => {
  const saved = {
    LOG_LEVEL: process.env.LOG_LEVEL,
    LOG_FORMAT: process.env.LOG_FORMAT,
    SELF_CLIENT_IP_HEADER: process.env.SELF_CLIENT_IP_HEADER,
  };
  try {
    process.env.LOG_LEVEL = "verbose";
    assert.throws(loadConfig, /LOG_LEVEL/);
    delete process.env.LOG_LEVEL;

    process.env.LOG_FORMAT = "yaml";
    assert.throws(loadConfig, /LOG_FORMAT/);
    delete process.env.LOG_FORMAT;

    process.env.SELF_CLIENT_IP_HEADER = "bad header!";
    assert.throws(loadConfig, /SELF_CLIENT_IP_HEADER/);

    process.env.SELF_CLIENT_IP_HEADER = "X-Getbased-Client-IP";
    assert.equal(loadConfig().selfClientIpHeader, "x-getbased-client-ip");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("logger prevents payload fields from clobbering ts, level, or event", () => {
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(JSON.parse(String(chunk))); return true; };
  try {
    const log = createLogger({ logLevel: "info", logFormat: "json", enableEvoluLogging: false });
    log.emit("info", "relay.test", { event: "spoofed", level: "debug", ts: "fake", extra: 1 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, "relay.test");
    assert.equal(lines[0].level, "info");
    assert.notEqual(lines[0].ts, "fake");
    assert.equal(lines[0].extra, 1);
  } finally { process.stdout.write = original; }
});

test("admin server rejects malformed protocol-relative URLs without crashing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-admin-"));
  const adminPort = 18000 + Math.floor(Math.random() * 1000);
  const cfg = {
    relayPort: 4000, adminPort, selfPort: 4003, selfBind: "127.0.0.1", selfEnabled: false,
    selfClientIpHeader: null, contextVerifierPort: 4004, contextVerifierBind: "127.0.0.1",
    contextVerifierSocket: null, contextVerifierEnabled: false, contextVerifierToken: null,
    relayName: "relay", dataDir: dir, quotaPerOwnerBytes: 1000, quotaGlobalBytes: 2000,
    maxCompactedTimestampsPerOwner: 100, maxCompactedTimestampsGlobal: 500,
    ownerTtlDays: 90, logLevel: "error", logFormat: "json", enableEvoluLogging: false, adminToken: null,
  };
  const metrics = createMetrics(cfg, logger);
  const tracker = createOwnerTracker(cfg, logger);
  const admin = createAdminServer(cfg, { emit() {}, getCurrentConnections: () => 0 }, metrics, tracker, () => true);
  try {
    await admin.start();
    const statusLine = await new Promise((resolve, reject) => {
      const sock = netConnect(adminPort, "127.0.0.1", () => {
        sock.end("GET //: HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      });
      let raw = "";
      sock.on("data", chunk => { raw += chunk.toString("utf8"); });
      sock.on("error", reject);
      sock.on("close", () => resolve(raw.split("\r\n")[0]));
    });
    assert.match(statusLine, /^HTTP\/1\.1 400 /);
    const health = await fetch(`http://127.0.0.1:${adminPort}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    const m = await (await fetch(`http://127.0.0.1:${adminPort}/metrics`)).json();
    assert.equal(m.owners.compactedTimestamps, 0);
  } finally {
    await admin.stop();
    tracker.stop();
    metrics.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup checks handle fresh, invalid, and valid SQLite databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-startup-"));
  const cfg = { dataDir: dir, relayName: "relay" };
  try {
    assert.deepEqual(runStartupChecks(cfg, logger), { ok: true, fresh: true });

    writeFileSync(join(dir, "relay.db"), "not-a-sqlite-file");
    const invalid = runStartupChecks(cfg, logger);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /Not a valid SQLite file/);

    rmSync(join(dir, "relay.db"));
    const db = new Database(join(dir, "relay.db"));
    try {
      db.exec('CREATE TABLE evolu_timestamp (t BLOB); CREATE TABLE evolu_usage (ownerId BLOB PRIMARY KEY, storedBytes INTEGER); CREATE TABLE evolu_writeKey (writeKey BLOB); CREATE TABLE evolu_message (timestamp BLOB)');
    } finally {
      db.close();
    }
    assert.deepEqual(runStartupChecks(cfg, logger), { ok: true, fresh: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
