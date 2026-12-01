import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, mock } from "node:test";
import { createConsole, createRun, Port } from "@evolu/common";
import { installPolyfills } from "@evolu/common/polyfills";
import { createRelayDeps } from "@evolu/nodejs";
import { WebSocket } from "ws";
import Database from "better-sqlite3";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createProtocolMessageForSync, applyProtocolMessageAsClient, createProtocolMessageBuffer, createTimestampsBuffer, InfiniteUpperBound, MessageType, ProtocolErrorCode, RangeType, SubscriptionFlags,
} from "@evolu/common/local-first";
import {memoryStorage} from "./helpers/replay-memory-storage.mjs";
import { compactOwner } from "../dist/lib/compact-owner.js";

import { createReplayProtectedRelay } from "../dist/lib/replay-protected-relay.js";

installPolyfills();

test("replay-protected relay starts, accepts WebSockets, and shuts down", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "replay-protected-relay-"));
  const previousCwd = process.cwd();
  const console = createConsole({ level: "silent" });
  const logger = {
    console,
    emit: () => {},
    getCurrentConnections: () => 0,
    setOwnerCallback: () => {},
  };
  const run = createRun({ ...createRelayDeps(), console, logger });
  let relay;

  try {
    process.chdir(dataDir);
    const result = await run.abortable(
      createReplayProtectedRelay({
        port: Port.orThrow(0),
        isOwnerWithinQuota: () => true,
      }),
    );
    assert.equal(result.ok, true, "relay should start");
    relay = result.value;
    assert.ok(relay.port > 0, "relay should expose its bound ephemeral port");

    const socket = new WebSocket(`ws://127.0.0.1:${relay.port}`);
    await once(socket, "open");
    const closed = once(socket, "close");
    socket.close();
    await closed;
  } finally {
    if (relay) await relay[Symbol.asyncDispose]();
    await run[Symbol.asyncDispose]();
    process.chdir(previousCwd);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function withRelay(callback, options = {}, prepare = () => {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-regression-"));
  const previousCwd = process.cwd();
  const console = createConsole({ level: "silent" });
  const logger = { console, emit() {}, getCurrentConnections() { return 0; }, setOwnerCallback() {} };
  const run = createRun({ ...createRelayDeps(), console, logger });
  const sockets = [];
  let relay;
  try {
    prepare(dataDir);
    process.chdir(dataDir);
    const result = await run.abortable(createReplayProtectedRelay({
      port: Port.orThrow(0), isOwnerWithinQuota: () => true, ...options,
    }));
    assert.equal(result.ok, true);
    relay = result.value;
    const connect = async (config) => {
      const socket = new WebSocket(`ws://127.0.0.1:${relay.port}`, config);
      sockets.push(socket);
      await once(socket, "open", { signal: AbortSignal.timeout(3000) });
      return socket;
    };
    await callback({ connect, dataDir, relay, run });
  } finally {
    for (const socket of sockets) socket.terminate();
    if (relay) await relay[Symbol.asyncDispose]();
    await run[Symbol.asyncDispose]();
    process.chdir(previousCwd);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const ownerBytes = Buffer.alloc(16, 1);
const ownerId = ownerBytes.toString("base64url");
const writeKey = Buffer.alloc(16, 2);
const oldMessage = { timestamp: { millis: 1000, counter: 0, nodeId: "0011223344556677" }, change: Buffer.alloc(80, 3) };
// Requests must carry at least 41 bytes per encrypted change in Evolu 8.18.
const freshMessage = { timestamp: { millis: 2000, counter: 0, nodeId: "0011223344556677" }, change: Buffer.alloc(64, 4) };
function request(messages = [], subscribe = false, owner = ownerId, key = writeKey) {
  const frame = createProtocolMessageBuffer(owner, {
    messageType: MessageType.Request, writeKey: key,
    subscriptionFlag: subscribe ? SubscriptionFlags.Subscribe : SubscriptionFlags.None,
  });
  for (const message of messages) frame.addMessage(message);
  return frame.unwrap();
}
function nextBinaryMessage(socket, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("Timed out waiting for binary message"));
    }, timeoutMs);
    const onMessage = (data, isBinary) => {
      if (!isBinary) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(data);
    };
    socket.on("message", onMessage);
  });
}
async function send(socket, frame) {
  const response = nextBinaryMessage(socket);
  socket.send(frame);
  return await response;
}

test("Evolu 8.7 wire fixture is persisted with the original owner key", async () => {
  // Generated by @evolu/common 8.7.0, used by the existing GetBased browser.
  const fixture = Buffer.from("01010101010101010101010101010101010001020202020202020202020202020202020101e807000100112233445566770150" + "03".repeat(80), "hex");
  await withRelay(async ({ connect }) => {
    await send(await connect(), fixture);
    const db = new Database("evolu-relay.db", { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT writeKey FROM evolu_writeKey").get().writeKey, writeKey);
      assert.equal(db.prepare("SELECT storedBytes FROM evolu_usage").get().storedBytes, 80);
    } finally { db.close(); }
  });
});

test("compaction filters replay-only and mixed broadcasts and still sends fresh writes", async () => {
  await withRelay(async ({ connect }) => {
    const writer = await connect();
    await send(writer, request([oldMessage]));
    const db = new Database("evolu-relay.db");
    try {
      compactOwner(db, ownerBytes);
      const subscriber = await connect();
      await send(subscriber, request([], true));
      const broadcasts = [];
      subscriber.on("message", (frame, isBinary) => { if (isBinary) broadcasts.push(frame); });
      await send(writer, request([oldMessage]));
      await sleep(40);
      assert.equal(broadcasts.length, 0, "an all-replay batch must not be broadcast");
      const delivered = nextBinaryMessage(subscriber);
      await send(writer, request([oldMessage, freshMessage]));
      const frame = await delivered;
      assert.equal(frame.includes(Buffer.alloc(80, 3)), false);
      assert.equal(frame.includes(Buffer.alloc(64, 4)), true);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 1);
      assert.equal(db.prepare("SELECT storedBytes FROM evolu_usage").get().storedBytes, 64);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM getbased_compacted_timestamp").get().n, 1);
    } finally { db.close(); }
  });
});

test("quota-rejected writes are neither persisted nor broadcast", async () => {
  await withRelay(async ({ connect }) => {
    const subscriber = await connect();
    await send(subscriber, request([], true));
    let broadcasts = 0;
    subscriber.on("message", (_frame, isBinary) => { if (isBinary) broadcasts++; });
    await send(await connect(), request([freshMessage]));
    await sleep(40);
    assert.equal(broadcasts, 0);
    const db = new Database("evolu-relay.db", { readonly: true });
    try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 0); }
    finally { db.close(); }
  }, { isOwnerWithinQuota: () => false });
});

test("heartbeat terminates dead paths and keeps responsive sockets connected", async () => {
  await withRelay(async ({ connect }) => {
    const responsive = await connect();
    const dead = await connect({ autoPong: false });
    await once(dead, "close", { signal: AbortSignal.timeout(3000) });
    assert.equal(responsive.readyState, WebSocket.OPEN);
    await send(responsive, request());
  }, { pingInterval: "40ms" });
});

test("oversized frames close only their connection", async () => {
  await withRelay(async ({ connect }) => {
    const bad = await connect();
    const closed = once(bad, "close", { signal: AbortSignal.timeout(3000) });
    bad.send(Buffer.alloc(1024 * 1024 + 1));
    await closed;
    await send(await connect(), request([freshMessage]));
  });
});

test("broadcast backlog disconnects a client that stops reading", async () => {
  await withRelay(async ({ connect }) => {
    const subscriber = await connect();
    await send(subscriber, request([], true));
    subscriber._socket.pause();
    const writer = await connect();
    try {
      // Exceed the 16 MiB queue plus the OS send buffer using real sockets.
      // The writer reads every acknowledgment; only the subscriber is stalled.
      for (let counter = 0; counter < 100; counter++) {
        await send(writer, request([{
          timestamp: { millis: 3000, counter, nodeId: "0011223344556677" },
          change: Buffer.alloc(256 * 1024),
        }]));
      }
      const closed = once(subscriber, "close", { signal: AbortSignal.timeout(3000) });
      subscriber._socket.resume();
      await closed;
      assert.equal(writer.readyState, WebSocket.OPEN);
    } finally { subscriber._socket.resume(); }
  });
});


test("relay HTTP health reads storage and other HTTP requests require an upgrade", async () => {
  await withRelay(async ({ relay, connect }) => {
    const base = `http://127.0.0.1:${relay.port}`;
    const health = await fetch(`${base}/health?probe=1`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    const head = await fetch(`${base}/health`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    for (const [path, method] of [["/", "GET"], ["/health", "POST"]]) {
      const response = await fetch(base + path, { method });
      assert.equal(response.status, 426);
      assert.equal(response.headers.get("upgrade"), "websocket");
    }
    await send(await connect(), request([freshMessage]));
  });
});

test("one connection keeps request order while other peers and heartbeats progress", { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let delayed = false;
  const secondOwner = Buffer.alloc(16, 7).toString("base64url");
  const thirdOwner = Buffer.alloc(16, 8).toString("base64url");
  try {
    await withRelay(async ({ connect }) => {
      const pipeline = await connect();
      const replies = [];
      const completed = Promise.withResolvers();
      pipeline.on("message", (frame, isBinary) => {
        if (!isBinary) return;
        replies.push(frame);
        if (replies.length === 2) completed.resolve();
      });
      pipeline.send(request([oldMessage]));
      pipeline.send(request([], true, secondOwner));
      try {
        await entered.promise;
        // A blocked quota callback must hold this connection's later request,
        // while another connection can still receive a reply.
        await send(await connect(), request([], true, thirdOwner));
        await sleep(60); // More than two heartbeat intervals with reads paused.
        assert.equal(pipeline.readyState, WebSocket.OPEN);
        assert.equal(replies.length, 0, "later requests must not overtake the blocked write");
      } finally { gate.resolve(); }
      await completed.promise;
      assert.deepEqual(replies.map(frame => frame.subarray(1, 17)), [ownerBytes, Buffer.alloc(16, 7)]);
    }, {
      pingInterval: "10ms",
      isOwnerWithinQuota: async () => {
        if (!delayed) { delayed = true; entered.resolve(); await gate.promise; }
        return true;
      },
    });
  } finally { gate.resolve(); }
});

test("a connection waits for its reply write before serving another request", { timeout: 5000 }, async () => {
  const written = Promise.withResolvers();
  let release;
  let hold = true;
  const originalSend = WebSocket.prototype.send;
  const sendMock = mock.method(WebSocket.prototype, "send", function (data, options, callback) {
    if (this._isServer && hold && options?.binary === true && typeof callback === "function") {
      return originalSend.call(this, data, options, error => {
        release = () => callback?.(error);
        written.resolve();
      });
    }
    return originalSend.call(this, data, options, callback);
  });
  try {
    await withRelay(async ({ connect }) => {
      const socket = await connect();
      await send(socket, request([], true));
      await written.promise;
      socket.send(request([freshMessage]));
      await sleep(40);
      const db = new Database("evolu-relay.db", { readonly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 0,
          "the next request must wait for the previous send callback");
        const reply = nextBinaryMessage(socket);
        hold = false; release();
        await reply;
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 1);
      } finally { hold = false; release?.(); db.close(); }
    });
  } finally { hold = false; release?.(); sendMock.mock.restore(); }
});


test("the new core preserves a 2.0.2 database, owner keys, and compacted replays", async () => {
  const compactedOwner = Buffer.alloc(16, 2);
  const legacyKey = Buffer.alloc(16, 11);
  const compactedKey = Buffer.alloc(16, 12);
  await withRelay(async ({ connect }) => {
    const socket = await connect();
    // Exercise C timestamp iteration against rows and hashes written by 8.18.
    const download = createProtocolMessageBuffer(ownerId, {
      messageType: MessageType.Request, writeKey: legacyKey,
    });
    download.addRange({ type: RangeType.Timestamps, upperBound: InfiniteUpperBound, timestamps: createTimestampsBuffer() });
    assert.equal((await send(socket, download.unwrap())).includes(Buffer.alloc(80, 21)), true);
    await send(socket, request([{ ...freshMessage, change: Buffer.alloc(64, 24) }], false, ownerId, legacyKey));
    await send(socket, request([{ ...oldMessage, change: Buffer.alloc(80, 22) }], false,
      compactedOwner.toString("base64url"), compactedKey));
    await send(socket, request([{ ...freshMessage, change: Buffer.alloc(64, 23) }], false,
      compactedOwner.toString("base64url"), compactedKey));
    const db = new Database("evolu-relay.db", { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT writeKey FROM evolu_writeKey WHERE ownerId=?").get(ownerBytes).writeKey, legacyKey);
      assert.deepEqual(db.prepare("SELECT writeKey FROM evolu_writeKey WHERE ownerId=?").get(compactedOwner).writeKey, compactedKey);
      assert.equal(db.prepare("SELECT storedBytes FROM evolu_usage WHERE ownerId=?").get(ownerBytes).storedBytes, 144);
      assert.equal(db.prepare("SELECT storedBytes FROM evolu_usage WHERE ownerId=?").get(compactedOwner).storedBytes, 64);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 3);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM getbased_compacted_timestamp").get().n, 1);
      assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    } finally { db.close(); }
  }, {}, dataDir => {
    const db = new Database(join(dataDir, "evolu-relay.db"));
    try { db.exec(readFileSync(new URL("./fixtures/relay-2.0.2.sql", import.meta.url), "utf8")); }
    finally { db.close(); }
  });
});

test("closing a connection cancels a held reply and discards queued writes before shutdown", { timeout: 5000 }, async () => {
  const written = Promise.withResolvers();
  const countRuns = snapshot => 1 + snapshot.children.reduce((sum, child) => sum + countRuns(child), 0);
  let serverSocket;
  let release;
  let hold = true;
  const originalSend = WebSocket.prototype.send;
  const sendMock = mock.method(WebSocket.prototype, "send", function (data, options, callback) {
    if (this._isServer && hold && options?.binary === true && typeof callback === "function") {
      serverSocket = this;
      return originalSend.call(this, data, options, error => {
        release = () => callback(error);
        written.resolve();
      });
    }
    return originalSend.call(this, data, options, callback);
  });
  try {
    await withRelay(async ({ connect, relay, run }) => {
      const idleRuns = countRuns(run.snapshot());
      try {
        const socket = await connect();
        // Put both frames in one TCP write so the second is already queued by
        // the parser while the first reply's completion callback is held.
        socket._socket.cork();
        socket.send(request([], true));
        socket.send(request([freshMessage]));
        socket._socket.uncork();
        await written.promise;
        assert.ok(countRuns(run.snapshot()) > idleRuns, "the reply task should still be pending");
        const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
        serverSocket.terminate();
        await closed;
        for (let attempt = 0; attempt < 100 && countRuns(run.snapshot()) !== idleRuns; attempt++) {
          await sleep(10);
        }
        assert.equal(countRuns(run.snapshot()), idleRuns,
          "socket close must settle the pending task without releasing its reply callback or stopping the relay");
        const db = new Database("evolu-relay.db", { readonly: true });
        try {
          assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n, 0,
            "the queued write must not run after its connection closes");
        } finally { db.close(); }
        assert.equal(run.signal.aborted, false, "connection cancellation must not abort the relay");
        hold = false;
        await send(await connect(), request([{ ...freshMessage, timestamp: { ...freshMessage.timestamp, millis: 3000 } }]));
        let timeout;
        try {
          await Promise.race([
            relay[Symbol.asyncDispose](),
            new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Relay shutdown stalled on the held reply")), 1000); }),
          ]);
        } finally { clearTimeout(timeout); }
      } finally { hold = false; release?.(); }
    });
  } finally { hold = false; release?.(); sendMock.mock.restore(); }
});


for (const count of [2, 128]) test(`a stale peer with compacted history reaches protocol convergence (${count} messages)`, async () => {
 await withRelay(async ({connect,run}) => {
  const history=Array.from({length:count},(_,i)=>({timestamp:{millis:1000+i*100,counter:0,nodeId:"0011223344556677"},change:Buffer.alloc(count>2?16000:64,(i%250)+1)}));
  const initial=await connect();
  for(let offset=0;offset<history.length;offset+=40)await send(initial,request(history.slice(offset,offset+40)));
  const db=new Database("evolu-relay.db");
  try {
   compactOwner(db,ownerBytes);
   const rebuilt=Array.from({length:64},(_,i)=>({timestamp:{millis:200000+i*100,counter:0,nodeId:"0011223344556677"},change:Buffer.alloc(64,5)}));
   await send(initial,request(rebuilt));
   const reconcile=async initialMessages=>{
    const client=memoryStorage(initialMessages);const clientRun=run.create({storage:client.storage});const socket=await connect();
    try {
     let outgoing=createProtocolMessageForSync({storage:client.storage})(ownerId);
     for(let round=0;round<12;round++) {
      const response=await send(socket,outgoing);const result=await clientRun.ok(applyProtocolMessageAsClient(response,{writeKey}));
      if(result.type==="Converged") {
       // A later full round on the same open connection must be a no-op.
       // Otherwise every routine sync starts uploading discarded history again.
       for(let repeat=0;repeat<3;repeat++) {
        const next=createProtocolMessageForSync({storage:client.storage})(ownerId);
        const settled=await clientRun.ok(applyProtocolMessageAsClient(await send(socket,next),{writeKey}));
        assert.equal(settled.type,"Converged","a settled connection must not request compacted payloads again");
       }
       return {client,rounds:round+1};
      }
      assert.equal(result.type,"Response");outgoing=result.message;
     }
     assert.fail("compacted replay must converge instead of resending the same history");
    } finally {socket.close();await clientRun[Symbol.asyncDispose]();}
   };
   const stale=await reconcile(history);
   assert.equal(stale.client.values.size,count+64);assert(stale.rounds<12);
   const fresh=await reconcile([]);assert.equal(fresh.client.values.size,64,"fresh restore gets only the rebuilt live history");
   assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_message").get().n,64);
   assert.equal(db.prepare("SELECT storedBytes FROM evolu_usage").get().storedBytes,4096);
  } finally {db.close();}
 });
});

test("exceeding maxSubscriptionsPerConnection closes the socket with 1008", async () => {
  await withRelay(async ({ connect }) => {
    const socket = await connect();
    const o1 = Buffer.alloc(16, 11).toString("base64url");
    const o2 = Buffer.alloc(16, 12).toString("base64url");
    const o3 = Buffer.alloc(16, 13).toString("base64url");
    await send(socket, request([], true, o1));
    await send(socket, request([], true, o2));
    // Re-subscribing to an already-subscribed owner stays within cap.
    await send(socket, request([], true, o1));

    let gotMessageAfterCap = false;
    socket.on("message", (_frame, isBinary) => { if (isBinary) gotMessageAfterCap = true; });
    const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
    socket.send(request([], true, o3));
    const [code] = await closed;
    assert.equal(code, 1008);
    assert.equal(gotMessageAfterCap, false, "refused subscription must not send a normal protocol response");
  }, { maxSubscriptionsPerConnection: 2 });
});

test("relay sends empty text heartbeat on connect and ping, and supports deleteOwner", async () => {
  await withRelay(async ({ relay, run }) => {
    const heartbeats = [];
    const socket = new WebSocket(`ws://127.0.0.1:${relay.port}`);
    const firstFrame = once(socket, "message", { signal: AbortSignal.timeout(3000) });
    socket.on("message", (data, isBinary) => {
      if (!isBinary && data.length === 0) heartbeats.push(Date.now());
    });
    await once(socket, "open", { signal: AbortSignal.timeout(3000) });
    const [initialData, initialIsBinary] = await firstFrame;
    assert.equal(initialIsBinary, false, "first frame on connect must be a text heartbeat");
    assert.equal(initialData.length, 0, "connect heartbeat must be an empty text frame");
    await send(socket, request([oldMessage], true));
    await sleep(120);
    assert.ok(heartbeats.length >= 2, `expected initial + ping heartbeats, got ${heartbeats.length}`);

    const db = new Database("evolu-relay.db");
    try {
      compactOwner(db, ownerBytes);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM getbased_compacted_timestamp").get().n, 1);

      // Wrong writeKey on compacted replay must return WriteKeyError.
      const wrongKey = Buffer.alloc(16, 99);
      const reply = await send(socket, request([oldMessage], false, ownerId, wrongKey));
      const expectedErr = Buffer.from(createProtocolMessageBuffer(ownerId, {
        messageType: MessageType.Response, errorCode: ProtocolErrorCode.WriteKeyError,
      }).unwrap());
      assert.deepEqual(Buffer.from(reply), expectedErr);

      // deleteOwner removes all owner data + tombstones and closes subscribed sockets.
      const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
      const deleted = await run(relay.deleteOwner(ownerId));
      assert.equal(deleted.ok, true);
      const [closeCode] = await closed;
      assert.equal(closeCode, 1000);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evolu_writeKey WHERE ownerId = ?").get(ownerBytes).n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM getbased_compacted_timestamp WHERE ownerId = ?").get(ownerBytes).n, 0);
    } finally { db.close(); }
  }, { pingInterval: "80ms" });
});
