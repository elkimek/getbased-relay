// Relay-side replay protection for owner compaction.
//
// Evolu replicas retain an append-only local message history. Deleting the
// relay copy alone is therefore temporary: an offline paired device can later
// upload every deleted message again. Compaction stores only each deleted
// message's 16-byte HLC timestamp in this table. The wrapped relay storage
// acknowledges exact replays without re-inserting their encrypted payloads.

import Database from "better-sqlite3";
import { createUnknownError, err, isNonEmptyArray, ok, trySync, type OwnerId } from "@evolu/common";
import {
  ownerIdBytesToOwnerId,
  timestampToTimestampBytes,
  type EncryptedCrdtMessage,
  type OwnerIdBytes,
  type RelaySqliteStorage,
  type RelayStorage,
} from "@evolu/common/local-first";
import {createReplaySessionStorage} from "./replay-session-storage.js";
import type { Logger } from "./logger.js";
import { withOwnerWriteLock } from "./owner-write-lock.js";

export const COMPACTION_REPLAY_TABLE = "getbased_compacted_timestamp";

export function ensureCompactionReplayTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${COMPACTION_REPLAY_TABLE} (
      "ownerId" blob not null,
      "timestamp" blob not null,
      primary key ("ownerId", "timestamp")
    ) strict, without rowid
  `);
}

export function preserveCompactedTimestamps(
  db: Database.Database,
  ownerId: Buffer,
): number {
  ensureCompactionReplayTable(db);
  return db.prepare(`
    INSERT OR IGNORE INTO ${COMPACTION_REPLAY_TABLE}
      ("ownerId", "timestamp")
    SELECT "ownerId", "timestamp"
    FROM evolu_message
    WHERE "ownerId" = ?
  `).run(ownerId).changes;
}

export function countCompactedTimestamps(
  db: Database.Database,
  ownerId: Buffer,
): number {
  ensureCompactionReplayTable(db);
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM ${COMPACTION_REPLAY_TABLE}
    WHERE "ownerId" = ?
  `).get(ownerId) as { count: number } | undefined;
  return row?.count ?? 0;
}

export interface ReplaySession extends Disposable {
  readonly storage: RelaySqliteStorage;
  readonly withBroadcast: (broadcast: (ownerId: OwnerId, messages: readonly EncryptedCrdtMessage[]) => void) => RelayStorage;
}
export interface CompactionReplayGuard extends Disposable {
  readonly createSession: () => ReplaySession;
  readonly storage: RelaySqliteStorage;
  /** Broadcast only accepted writes while compaction still holds off. */
  readonly withBroadcast: (
    broadcast: (ownerId: OwnerId, messages: readonly EncryptedCrdtMessage[]) => void,
  ) => RelayStorage;
}

export function createCompactionReplayGuard(
  dbPath: string,
  storage: RelaySqliteStorage,
  logger: Logger,
): CompactionReplayGuard {
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma("busy_timeout = 30000");
  ensureCompactionReplayTable(db);
  const wasCompacted = db.prepare(`
    SELECT 1
    FROM ${COMPACTION_REPLAY_TABLE}
    WHERE "ownerId" = ? AND "timestamp" = ?
  `);
  const deleteOwnerReplayState = db.prepare(`
    DELETE FROM ${COMPACTION_REPLAY_TABLE}
    WHERE "ownerId" = ?
  `);

  const sessions = new Set<ReturnType<typeof createReplaySessionStorage<RelaySqliteStorage>>>();
  function createSession(): ReplaySession {
    const session = createReplaySessionStorage(storage);
    sessions.add(session);
    function createGuardedStorage(
      broadcast?: (ownerId: OwnerId, messages: readonly EncryptedCrdtMessage[]) => void,
    ): RelaySqliteStorage {
      return {
        ...session.storage,
        writeMessages: (ownerIdBytes, writeKey, messages) => async (run) => {
          const ownerId = ownerIdBytesToOwnerId(ownerIdBytes);
          return withOwnerWriteLock(ownerId, async () => {
            const accepted: EncryptedCrdtMessage[] = [];
            let rejectedBytes = 0;
            const acknowledged: ReturnType<typeof timestampToTimestampBytes>[] = [];
            for (const message of messages) {
              const timestamp = timestampToTimestampBytes(message.timestamp);
              if (wasCompacted.get(Buffer.from(ownerIdBytes), Buffer.from(timestamp))) {
                rejectedBytes += message.change.length;
                acknowledged.push(timestamp);
              } else {
                accepted.push(message);
              }
            }

            const rejectedMessages = messages.length - accepted.length;
            if (!isNonEmptyArray(accepted)) {
              // Evolu 8.30+ checks writeKey inside RelayStorage.writeMessages
              // rather than before it; never acknowledge replays for a wrong key.
              const valid = trySync(
                () => storage.validateWriteKey(ownerIdBytes, writeKey),
                createUnknownError,
              );
              if (!valid.ok) return valid;
              if (!valid.value) {
                return err({ type: "StorageWriteKeyError", ownerId });
              }
              if (rejectedMessages > 0) {
                logger.emit("info", "compaction.replay_filtered", {
                  ownerId,
                  rejectedMessages,
                  rejectedBytes,
                  acceptedMessages: 0,
                });
              }
              session.acknowledge(ownerIdBytes, acknowledged);
              return ok();
            }
            const result = await run(storage.writeMessages(ownerIdBytes, writeKey, accepted));
            // The protocol normally broadcasts its original, unfiltered batch.
            // Send the accepted batch here, after persistence and before releasing
            // the same-owner lock, so compaction cannot slip between the two.
            if (result.ok) {
              if (rejectedMessages > 0) {
                logger.emit("info", "compaction.replay_filtered", {
                  ownerId,
                  rejectedMessages,
                  rejectedBytes,
                  acceptedMessages: accepted.length,
                });
              }
              session.acknowledge(ownerIdBytes, acknowledged);
              broadcast?.(ownerId, accepted);
            }
            return result;
          });
        },
        deleteOwner: (ownerIdBytes: OwnerIdBytes) => async (run) => {
          const ownerId = ownerIdBytesToOwnerId(ownerIdBytes);
          return withOwnerWriteLock(ownerId, async () => {
            const result = await run(storage.deleteOwner(ownerIdBytes));
            if (!result.ok) return result;
            const cleaned = trySync(
              () => deleteOwnerReplayState.run(Buffer.from(ownerIdBytes)),
              createUnknownError,
            );
            if (!cleaned.ok) return cleaned;
            for (const active of sessions) active.forgetOwner(ownerIdBytes);
            return ok();
          });
        },
      };
    }

    return {storage: createGuardedStorage(), withBroadcast: createGuardedStorage,
    [Symbol.dispose]() {session.dispose(); sessions.delete(session);}};
  }
  const defaultSession = createSession();
  return {
    ...defaultSession,
    createSession,
    [Symbol.dispose]() {
      for (const session of sessions) session.dispose();
      sessions.clear();
      db.close();
    },
  };
}
