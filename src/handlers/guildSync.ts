import crypto from 'crypto';
import { Client, Guild, PermissionFlagsBits } from 'discord.js';
import { MongoClient } from 'mongodb';
import { logger } from '../utils/logger';
import { getRedisClient } from '../utils/redisClient';
import { REDIS_KEYS, REDIS_TTL } from '../cache/redisCache';

// cached guild sync record stored in redis under aero:guild:{guildId}
export interface GuildSyncRedisRecord {
  guildId: string;
  name: string;
  ownerId: string;
  memberCount: number;
  botHasPermissions: boolean;
  features: string[];
  hash: string;
}

// full mongodb document persisted to antiraid.bot_guilds
interface GuildSyncMongoDoc {
  guildId: string;
  name: string;
  ownerId: string;
  icon: string | null;
  memberCount: number;
  botHasPermissions: boolean;
  botJoinedAt: Date | null;
  lastUpdated: Date;
  features: string[];
  hash: string;
}

let guildSyncInterval: ReturnType<typeof setInterval> | null = null;
const l1GuildHashes = new Map<string, string>();

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// computes a deterministic sha-256 content hash over stable guild attributes so unchanged guilds skip db writes
export function computeGuildHash(record: Omit<GuildSyncRedisRecord, 'hash'>): string {
  const normalized = {
    guildId: record.guildId,
    name: record.name,
    ownerId: record.ownerId,
    memberCount: record.memberCount,
    botHasPermissions: record.botHasPermissions,
    features: [...record.features].sort(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function buildGuildPayload(guild: Guild): {
  redisRecord: GuildSyncRedisRecord;
  mongoDoc: GuildSyncMongoDoc;
} {
  const botMember = guild.members.me;
  const botHasPermissions =
    botMember !== null &&
    (botMember.permissions.has(PermissionFlagsBits.Administrator) ||
      botMember.permissions.has(PermissionFlagsBits.ManageGuild));

  const memberCount = guild.memberCount > 0 ? guild.memberCount : guild.members.cache.size;
  const features = Array.isArray(guild.features) ? [...guild.features] : [];

  const baseRecord: Omit<GuildSyncRedisRecord, 'hash'> = {
    guildId: guild.id,
    name: guild.name,
    ownerId: guild.ownerId,
    memberCount,
    botHasPermissions,
    features,
  };
  const hash = computeGuildHash(baseRecord);

  const redisRecord: GuildSyncRedisRecord = {
    ...baseRecord,
    hash,
  };

  const mongoDoc: GuildSyncMongoDoc = {
    guildId: guild.id,
    name: guild.name,
    ownerId: guild.ownerId,
    icon: guild.iconURL({ extension: 'png', size: 64 }),
    memberCount,
    botHasPermissions,
    botJoinedAt: guild.joinedAt,
    lastUpdated: new Date(),
    features,
    hash,
  };

  return { redisRecord, mongoDoc };
}

function parseCachedHash(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<GuildSyncRedisRecord>;
    return typeof parsed.hash === 'string' ? parsed.hash : null;
  } catch (error: unknown) {
    logger.warn(`[GuildSync] invalid cached guild json in redis: ${formatErrorMessage(error)}`);
    return null;
  }
}

// retrieves a guild sync record from redis first, falling back to mongodb on cache miss
export async function getGuildSyncRecord(
  guildId: string,
  mongoClient?: MongoClient,
): Promise<GuildSyncRedisRecord | null> {
  const redis = getRedisClient();
  const key = REDIS_KEYS.guild(guildId);

  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(key);
      if (raw !== null) {
        return JSON.parse(raw) as GuildSyncRedisRecord;
      }
    } catch (error: unknown) {
      logger.error(
        `[GuildSync] redis get failed for guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  if (mongoClient !== undefined) {
    try {
      const db = mongoClient.db('antiraid');
      const guildsCollection = db.collection<GuildSyncMongoDoc>('bot_guilds');
      const doc = await guildsCollection.findOne({ guildId });
      if (doc === null) {
        return null;
      }
      const baseRecord: Omit<GuildSyncRedisRecord, 'hash'> = {
        guildId: doc.guildId,
        name: doc.name,
        ownerId: doc.ownerId,
        memberCount: doc.memberCount,
        botHasPermissions: doc.botHasPermissions,
        features: Array.isArray(doc.features) ? doc.features : [],
      };
      const record: GuildSyncRedisRecord = {
        ...baseRecord,
        hash: typeof doc.hash === 'string' ? doc.hash : computeGuildHash(baseRecord),
      };
      if (redis.isAvailable()) {
        await redis.set(key, JSON.stringify(record), REDIS_TTL.GUILD);
      }
      return record;
    } catch (error: unknown) {
      logger.error(
        `[GuildSync] mongodb lookup failed for guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  return null;
}

// syncs all cached guilds using redis mget + content-hash diffing so unchanged guilds skip mongodb writes
export async function syncAllGuilds(client: Client, mongoClient: MongoClient): Promise<void> {
  try {
    logger.info('[GuildSync] starting redis-first guild sync...');
    const t0 = performance.now();

    const guilds = Array.from(client.guilds.cache.values());
    const payloads: { redisRecord: GuildSyncRedisRecord; mongoDoc: GuildSyncMongoDoc }[] = [];

    for (const guild of guilds) {
      try {
        payloads.push(buildGuildPayload(guild));
      } catch (err: unknown) {
        logger.warn(
          `[GuildSync] error mapping guild ${guild.name} (${guild.id}): ${formatErrorMessage(err)}`,
        );
      }
    }

    const t1 = performance.now();
    logger.info(`[GuildSync] local ram mapping took ${((t1 - t0) / 1000).toFixed(3)}s`);

    const redis = getRedisClient();
    const redisAvailable = redis.isAvailable();
    let cachedRawList: (string | null)[] = payloads.map(() => null);

    if (redisAvailable && payloads.length > 0) {
      try {
        const keys = payloads.map((p) => REDIS_KEYS.guild(p.redisRecord.guildId));
        cachedRawList = await redis.mget(keys);
      } catch (error: unknown) {
        logger.error(
          `[GuildSync] redis mget failed, falling back to l1/mongodb diffing: ${formatErrorMessage(error)}`,
        );
      }
    }

    const changedPayloads: {
      redisRecord: GuildSyncRedisRecord;
      mongoDoc: GuildSyncMongoDoc;
    }[] = [];

    for (let i = 0; i < payloads.length; i += 1) {
      const payload = payloads[i];
      const { guildId, hash } = payload.redisRecord;

      const redisHash = redisAvailable ? parseCachedHash(cachedRawList[i] ?? null) : null;
      const knownHash = redisHash ?? l1GuildHashes.get(guildId) ?? null;

      if (knownHash === hash) {
        // refresh l1 hash when redis confirmed unchanged state on boot
        l1GuildHashes.set(guildId, hash);
        continue;
      }

      changedPayloads.push(payload);
    }

    const db = mongoClient.db('antiraid');
    const guildsCollection = db.collection<GuildSyncMongoDoc>('bot_guilds');

    if (changedPayloads.length > 0) {
      const bulkOps = changedPayloads.map(({ mongoDoc }) => ({
        updateOne: {
          filter: { guildId: mongoDoc.guildId },
          update: { $set: mongoDoc },
          upsert: true,
        },
      }));
      await guildsCollection.bulkWrite(bulkOps);

      for (const { redisRecord } of changedPayloads) {
        l1GuildHashes.set(redisRecord.guildId, redisRecord.hash);
      }

      if (redisAvailable) {
        await Promise.all(
          changedPayloads.map(async ({ redisRecord }) => {
            try {
              const wrote = await redis.set(
                REDIS_KEYS.guild(redisRecord.guildId),
                JSON.stringify(redisRecord),
                REDIS_TTL.GUILD,
              );
              if (!wrote) {
                logger.warn(
                  `[GuildSync] redis.set returned false for guild ${redisRecord.guildId}`,
                );
              }
            } catch (error: unknown) {
              logger.error(
                `[GuildSync] failed writing guild ${redisRecord.guildId} to redis: ${formatErrorMessage(error)}`,
              );
            }
          }),
        );
      }
    }

    const t2 = performance.now();
    logger.info(
      `[GuildSync] changed/new guilds: ${String(changedPayloads.length)}/${String(payloads.length)} | mongodb sync took ${((t2 - t1) / 1000).toFixed(3)}s`,
    );

    const currentGuildIds = guilds.map((g) => g.id);
    if (typeof guildsCollection.deleteMany === 'function') {
      await guildsCollection.deleteMany({
        guildId: { $nin: currentGuildIds },
      });
    }

    for (const cachedGuildId of Array.from(l1GuildHashes.keys())) {
      if (!currentGuildIds.includes(cachedGuildId)) {
        l1GuildHashes.delete(cachedGuildId);
      }
    }

    const t3 = performance.now();
    logger.info(
      `[GuildSync] cleanup took ${((t3 - t2) / 1000).toFixed(3)}s | total guilds tracked: ${String(payloads.length)}`,
    );
  } catch (error: unknown) {
    logger.error(`[GuildSync] error syncing guilds: ${formatErrorMessage(error)}`);
  }
}

// syncs a single guild via hash diffing to avoid redundant writes and updates redis + mongodb
export async function syncSingleGuild(guild: Guild, mongoClient: MongoClient): Promise<void> {
  try {
    const { redisRecord, mongoDoc } = buildGuildPayload(guild);
    const redis = getRedisClient();
    const key = REDIS_KEYS.guild(guild.id);

    let knownHash = l1GuildHashes.get(guild.id) ?? null;
    if (knownHash === null && redis.isAvailable()) {
      try {
        knownHash = parseCachedHash(await redis.get(key));
      } catch (error: unknown) {
        logger.error(
          `[GuildSync] redis read failed in syncSingleGuild for ${guild.id}: ${formatErrorMessage(error)}`,
        );
      }
    }

    if (knownHash === redisRecord.hash) {
      l1GuildHashes.set(guild.id, redisRecord.hash);
      return;
    }

    const db = mongoClient.db('antiraid');
    const guildsCollection = db.collection<GuildSyncMongoDoc>('bot_guilds');
    await guildsCollection.updateOne(
      { guildId: guild.id },
      { $set: mongoDoc },
      { upsert: true },
    );

    l1GuildHashes.set(guild.id, redisRecord.hash);
    if (redis.isAvailable()) {
      const wrote = await redis.set(key, JSON.stringify(redisRecord), REDIS_TTL.GUILD);
      if (!wrote) {
        logger.warn(`[GuildSync] redis.set returned false for guild ${guild.id}`);
      }
    }

    logger.info(`[GuildSync] synced guild: ${guild.name} (${guild.id})`);
  } catch (error: unknown) {
    logger.error(
      `[GuildSync] error syncing guild ${guild.name} (${guild.id}): ${formatErrorMessage(error)}`,
    );
  }
}

// removes a guild from l1 cache, redis, and mongodb when the bot leaves a server
export async function removeGuildFromDB(
  guildId: string,
  mongoClient: MongoClient,
): Promise<void> {
  l1GuildHashes.delete(guildId);

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      await redis.del(REDIS_KEYS.guild(guildId));
    } catch (error: unknown) {
      logger.error(
        `[GuildSync] error deleting guild ${guildId} from redis: ${formatErrorMessage(error)}`,
      );
    }
  }

  try {
    const db = mongoClient.db('antiraid');
    const guildsCollection = db.collection<GuildSyncMongoDoc>('bot_guilds');
    await guildsCollection.deleteOne({ guildId });
    logger.info(`[GuildSync] removed guild ${guildId} from database`);
  } catch (error: unknown) {
    logger.error(
      `[GuildSync] error removing guild ${guildId} from mongodb: ${formatErrorMessage(error)}`,
    );
  }
}

// starts periodic background guild sync at 30-minute intervals
export function startGuildSync(
  client: Client,
  mongoClient: MongoClient,
): ReturnType<typeof setInterval> {
  if (guildSyncInterval !== null) {
    clearInterval(guildSyncInterval);
  }
  guildSyncInterval = setInterval(() => {
    logger.info('[GuildSync] running scheduled guild sync...');
    void syncAllGuilds(client, mongoClient);
  }, 30 * 60 * 1000);
  guildSyncInterval.unref();
  logger.info('[GuildSync] scheduler started (30min intervals)');
  return guildSyncInterval;
}

// stops the periodic guild sync scheduler
export function stopGuildSync(): void {
  if (guildSyncInterval !== null) {
    clearInterval(guildSyncInterval);
    guildSyncInterval = null;
  }
}

// clears in-memory hash state for deterministic unit testing
export function clearGuildSyncCache(): void {
  l1GuildHashes.clear();
}

export default {
  syncAllGuilds,
  syncSingleGuild,
  removeGuildFromDB,
  startGuildSync,
  stopGuildSync,
  getGuildSyncRecord,
  computeGuildHash,
  clearGuildSyncCache,
};
