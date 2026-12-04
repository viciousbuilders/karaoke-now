/**
 * LiveKit key rotation with Upstash Redis.
 *
 * Strategy: Least-loaded with room affinity (as specified in docs/IDEOLOGY.md).
 * - New rooms assigned to the key with fewest active rooms (TTL-based counting)
 * - Existing rooms always use their assigned key (room affinity, no split)
 * - Exhausted keys are marked and skipped for new assignments
 * - Falls back to deterministic hash if Redis is unreachable
 *
 * Room counts use TTL-based counting: each room:X:key mapping has a TTL.
 * To find the least-loaded key, we count active mappings per key via SCAN.
 * Expired TTLs self-clean via SCAN (only non-expired keys appear in results).
 *
 * Exhaustion tracking uses a Redis Set per key (SADD) to count distinct rooms
 * reporting failures. Global exhaustion requires EXHAUST_THRESHOLD distinct rooms.
 * A separate quota_hit marker (1hr TTL) allows single-report re-exhaustion for
 * keys that have recently been marked exhausted (handles the 5-min cooldown cycle).
 *
 * On forceNext: if the key is already exhausted (or has recent quota_hit), delete
 * the room mapping and reassign to a healthy key. Otherwise, record the report and
 * return a valid token so network blips don't produce false positives.
 *
 * `forceNext` is a report, not an assertion, and it writes state shared by every room on
 * that key. Nothing here can tell a real report from an invented one, so the callers gate
 * it before it arrives: the worker endpoint only forwards `keyHint=next` for a room that
 * has live participants (`party/token.ts`).
 *
 * Runtime-agnostic on purpose: the env and the Redis client are passed in, so the
 * Next route and the worker run the same rotation rather than two copies. The
 * two hosts read two separate env stores, so `room:<code>:keyfp` pins which key the
 * stored index resolved to and a mismatch reassigns instead of splitting the room.
 *
 * See docs/IDEOLOGY.md for full architecture decisions.
 */

import type { EnvReader } from "./env";
import type { RedisClient } from "./redis";
import { createSharedLogger } from "./log";

const log = createSharedLogger("KeyRotation");

export interface LiveKitKeySet {
  apiKey: string;
  apiSecret: string;
  url: string;
}

// Scan env vars for key sets: LIVEKIT_API_KEY, _2, _3, ... _20
export function getKeySets(env: EnvReader): LiveKitKeySet[] {
  const sets: LiveKitKeySet[] = [];
  const defaultUrl = env("LIVEKIT_URL") ?? env("NEXT_PUBLIC_LIVEKIT_URL") ?? "";
  // Primary (no suffix) + _2 through _20 = up to 20 key sets
  const suffixes = ["", ...Array.from({ length: 19 }, (_, i) => `_${i + 2}`)];

  for (const suffix of suffixes) {
    const apiKey = env(`LIVEKIT_API_KEY${suffix}`);
    const apiSecret = env(`LIVEKIT_API_SECRET${suffix}`);
    if (!apiKey || !apiSecret) continue;
    sets.push({
      apiKey,
      apiSecret,
      url: env(`LIVEKIT_URL${suffix}`) ?? defaultUrl,
    });
  }
  return sets;
}

// Deterministic hash fallback (no Redis)
function hashRoomToKey(room: string, total: number): number {
  let hash = 0;
  for (let i = 0; i < room.length; i++) {
    hash = ((hash << 5) - hash + room.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % total;
}

/**
 * The room mapping stores an *index* into `getKeySets(env)`, and that index is now
 * resolved against two independently managed env stores (Vercel's and the worker's). A
 * variant present on one host and missing on the other shifts every later index, so index
 * 1 means a different LiveKit project per host and the two halves of one room silently
 * cannot hear each other. The fingerprint is written beside the mapping and rechecked on
 * every affinity hit so that divergence reassigns loudly instead of resolving quietly.
 * It is a non-reversible hash: the api key itself never enters Redis.
 */
function keyFingerprint(apiKey: string): string {
  let hash = 0;
  for (let i = 0; i < apiKey.length; i++) {
    hash = ((hash << 5) - hash + apiKey.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

// Room mapping TTL: 2 hours. Kept alive by the client-side token refresh (every 30min
// in useLiveKit.ts). With 4 refresh windows per TTL, 3 consecutive failures needed
// to expire - resilient to transient network issues.
const ROOM_KEY_TTL = 7200;     // 2 hours - room-to-key mapping
const EXHAUSTED_TTL = 300;     // 5 min - key exhaustion cooldown
const QUOTA_HIT_TTL = 3600;    // 1 hour - "this key had quota issues recently" marker
// 3 distinct rooms to mark a key globally exhausted. This filters one room's network
// blip, not an adversary: room codes are free to invent, so distinctness is only worth
// something because the caller has to prove the room has people in it first.
const EXHAUST_THRESHOLD = 3;
const EXHAUST_WINDOW = 60;     // fixed window from first report

/**
 * Count active rooms per key using SCAN (TTL-based counting).
 * Each room:X:key mapping has a TTL. We count non-expired ones per key index.
 * Self-cleaning: expired mappings don't appear in SCAN results.
 */
async function countRoomsPerKey(r: RedisClient, totalKeys: number): Promise<number[]> {
  const counts = new Array<number>(totalKeys).fill(0);

  let cursor = 0;
  do {
    const [nextCursor, keys] = await r.scan(cursor, { match: "room:*:key", count: 100 });
    cursor = typeof nextCursor === "string" ? parseInt(nextCursor, 10) : nextCursor;

    if (keys.length > 0) {
      // Batch GET all found room keys
      const pipeline = r.pipeline();
      for (const key of keys) {
        pipeline.get(key);
      }
      const values = await pipeline.exec<(number | null)[]>();

      for (const val of values) {
        if (val !== null && val >= 0 && val < totalKeys) {
          counts[val]!++;
        }
      }
    }
  } while (cursor !== 0);

  return counts;
}

/**
 * Get the key set for a room.
 * - Existing rooms: use stored mapping (room affinity)
 * - New rooms: least-loaded non-exhausted key, assigned with SET NX (atomic)
 * - Exhausted key + existing mapping: delete mapping and reassign to healthy key
 * - Redis down or absent: fall back to deterministic hash function
 */
export async function getKeyForRoom(
  room: string,
  keySets: LiveKitKeySet[],
  forceNext: boolean,
  r: RedisClient | null,
): Promise<{ keySet: LiveKitKeySet; index: number } | { error: "room-exhausted" | "all-exhausted" } | null> {
  if (keySets.length === 0) return null;

  if (!r) {
    const idx = hashRoomToKey(room, keySets.length);
    return { keySet: keySets[idx]!, index: idx };
  }

  try {
    // Room code validation is done at the API boundary (both callers use validateRoomCode).
    const roomKey = `room:${room}:key`;
    const fpKey = `room:${room}:keyfp`;

    // Read room's current key mapping once (reused by both forceNext and affinity check)
    const currentKey = await r.get<number>(roomKey);

    // C2 fix: forceNext now has two behaviors based on key state:
    // - Key already exhausted or has recent quota_hit: return room-exhausted immediately
    // - Key appears healthy: record the report via SADD but return a valid token (no false positive)
    if (forceNext && currentKey !== null && currentKey >= 0 && currentKey < keySets.length) {
      const reportSetKey = `key:${currentKey}:report_rooms`;
      // Always record the report
      await r.sadd(reportSetKey, room);
      const ttl = await r.ttl(reportSetKey);
      if (ttl < 0) {
        await r.expire(reportSetKey, EXHAUST_WINDOW);
      }
      const distinctCount = await r.scard(reportSetKey);

      // Check if threshold met - mark globally exhausted
      if (distinctCount >= EXHAUST_THRESHOLD) {
        await r.set(`key:${currentKey}:exhausted`, "1", { ex: EXHAUSTED_TTL, nx: true });
        // S1 fix: also set quota_hit marker (1hr) so single reports re-exhaust quickly
        await r.set(`key:${currentKey}:quota_hit`, "1", { ex: QUOTA_HIT_TTL, nx: true });
      }

      // S1 fix: if key had quota issues recently, single report re-exhausts immediately
      const [isExhausted, hadQuotaHit] = await Promise.all([
        r.exists(`key:${currentKey}:exhausted`),
        r.exists(`key:${currentKey}:quota_hit`),
      ]);

      if (isExhausted || hadQuotaHit) {
        // Key is known-bad. Re-mark exhausted if not already.
        if (!isExhausted && hadQuotaHit) {
          await r.set(`key:${currentKey}:exhausted`, "1", { ex: EXHAUSTED_TTL, nx: true });
        }
        // Delete room mapping so we can reassign to a healthy key below.
        // Existing users on the old key keep their connections alive; they'll
        // migrate on the next token refresh (30-min interval).
        await r.del(roomKey, fpKey);
        // Fall through to new-room assignment path
      }

      // C2 fix: key appears healthy (no exhaustion, no recent quota_hit).
      // Don't return room-exhausted - it might be a network blip.
      // Fall through to the normal affinity path and return a valid token.
    }

    // Check existing room-to-key mapping (reuse the GET we already did)
    // Note: if forceNext deleted the mapping above, currentKey is stale - re-read.
    const effectiveKey = await r.get<number>(roomKey);
    if (effectiveKey !== null) {
      if (!keySets[effectiveKey]) {
        log.error(
          "Redis mapping references missing key index",
          { room, currentKey: effectiveKey, configuredKeyCount: keySets.length },
        );
        await r.del(roomKey, fpKey);
        // Fall through to new-room assignment
      } else {
        const exhausted = await r.exists(`key:${effectiveKey}:exhausted`);
        const fingerprint = keyFingerprint(keySets[effectiveKey]!.apiKey);
        const storedFingerprint = exhausted ? null : await r.get<string>(fpKey);
        if (storedFingerprint && storedFingerprint !== fingerprint) {
          log.error(
            "Room mapping resolves to a different LiveKit key on this host - the key variant set must be identical on every host that mints tokens",
            { room, currentKey: effectiveKey, configuredKeyCount: keySets.length },
          );
          await r.del(roomKey, fpKey);
          // Fall through to new-room assignment
        } else if (!exhausted) {
          // Key is healthy - use it (room affinity)
          await r.set(fpKey, fingerprint, { ex: ROOM_KEY_TTL });
          await r.expire(roomKey, ROOM_KEY_TTL);
          return { keySet: keySets[effectiveKey]!, index: effectiveKey };
        } else {
          // Key is exhausted - delete mapping so we reassign to a healthy key.
          // Existing connections survive; users migrate on next token refresh.
          await r.del(roomKey, fpKey);
          // Fall through to new-room assignment
        }
      }
    }

    // No mapping - new room. Find least-loaded non-exhausted key.

    // 1. Check which keys are exhausted
    const pipeline = r.pipeline();
    for (let i = 0; i < keySets.length; i++) {
      pipeline.exists(`key:${i}:exhausted`);
    }
    const exhaustionResults = await pipeline.exec<number[]>();

    const nonExhausted = keySets
      .map((_, i) => i)
      .filter((i) => (exhaustionResults[i] ?? 1) === 0);

    if (nonExhausted.length === 0) {
      return { error: "all-exhausted" as const };
    }

    // 2. Count active rooms per key (TTL-based counting via SCAN)
    const roomCounts = await countRoomsPerKey(r, keySets.length);

    // 3. Pick the non-exhausted key with the fewest rooms (least-loaded)
    // S3 fix: random tie-breaking to avoid burst skew toward lowest index
    let bestIdx = nonExhausted[0]!;
    let bestCount = Infinity;
    for (const idx of nonExhausted) {
      const count = roomCounts[idx]!;
      if (count < bestCount || (count === bestCount && Math.random() > 0.5)) {
        bestCount = count;
        bestIdx = idx;
      }
    }

    // 4. Atomic SET NX - prevents race where two concurrent requests
    //    for the same new room get different keys
    const wasSet = await r.set(roomKey, bestIdx, { ex: ROOM_KEY_TTL, nx: true });

    if (!wasSet) {
      const assignedKey = await r.get<number>(roomKey);
      if (assignedKey !== null && keySets[assignedKey]) {
        await r.set(fpKey, keyFingerprint(keySets[assignedKey]!.apiKey), { ex: ROOM_KEY_TTL, nx: true });
        return { keySet: keySets[assignedKey]!, index: assignedKey };
      }
      await r.set(roomKey, bestIdx, { ex: ROOM_KEY_TTL, nx: true });
      const finalKey = await r.get<number>(roomKey);
      if (finalKey !== null && keySets[finalKey]) {
        await r.set(fpKey, keyFingerprint(keySets[finalKey]!.apiKey), { ex: ROOM_KEY_TTL, nx: true });
        return { keySet: keySets[finalKey]!, index: finalKey };
      }
      return null;
    }

    await r.set(fpKey, keyFingerprint(keySets[bestIdx]!.apiKey), { ex: ROOM_KEY_TTL });
    return { keySet: keySets[bestIdx]!, index: bestIdx };
  } catch (err) {
    log.error("Redis error, falling back to hash:", err);
    const idx = hashRoomToKey(room, keySets.length);
    return { keySet: keySets[idx]!, index: idx };
  }
}
