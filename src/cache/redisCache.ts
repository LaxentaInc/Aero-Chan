import { getRedisClient } from '../utils/redisClient';
import { logger } from '../utils/logger';

// canonical redis ttl constants (in seconds) matching the architecture specification
export const REDIS_TTL = {
  PREFIX: 86_400,
  AFK: 86_400,
  GUILD: 3_600,
  CONFIG: 3_600,
  BACKUP: 86_400,
  STRIP: 604_800,
  BUTTON: 28_800,
  BUTTON_MAX: 86_400,
} as const;

// canonical redis key builders shared across prefix, afk, guild sync, automod, antiraid, and button persistence
export const REDIS_KEYS = {
  prefix: (guildId: string): string => `aero:prefix:${guildId}`,
  afk: (guildId: string, userId: string): string => `aero:afk:${guildId}:${userId}`,
  guild: (guildId: string): string => `aero:guild:${guildId}`,
  antiraidMain: (guildId: string): string => `aero:antiraid:main:${guildId}`,
  cfg: (moduleName: string, guildId: string): string => `aero:cfg:${moduleName}:${guildId}`,
  antinukeBackup: (guildId: string): string => `aero:antinuke:backup:${guildId}`,
  antinukeStrip: (guildId: string, userId: string): string =>
    `aero:antinuke:strip:${guildId}:${userId}`,
  apaStrip: (guildId: string, userId: string): string => `aero:apa:strip:${guildId}:${userId}`,
  apaRoleNeut: (guildId: string, roleId: string): string =>
    `aero:apa:role_neut:${guildId}:${roleId}`,
  button: (customId: string): string => `aero:btn:${customId}`,
} as const;

export interface L1CacheReadable<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): unknown;
}

export interface L1CacheWritable<T> {
  set(key: string, value: T): unknown;
}

export interface L1CacheDeletable {
  delete?(key: string): unknown;
  del?(key: string): unknown;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// reads l1 -> redis -> backing store (hydrateFn), populating redis and l1 on cold miss
export async function getOrHydrate<T>(
  key: string,
  ttlSeconds: number,
  hydrateFn: () => Promise<T | null>,
  l1Cache?: L1CacheReadable<T>,
): Promise<T | null> {
  if (l1Cache !== undefined) {
    const l1Hit = l1Cache.get(key);
    if (l1Hit !== undefined) {
      return l1Hit;
    }
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const cachedRaw = await redis.get(key);
      if (cachedRaw !== null) {
        try {
          const parsed = JSON.parse(cachedRaw) as T;
          if (l1Cache !== undefined) {
            l1Cache.set(key, parsed);
          }
          return parsed;
        } catch (parseError: unknown) {
          logger.warn(
            `[RedisCache] invalid json at key "${key}", re-hydrating: ${formatError(parseError)}`,
          );
        }
      }
    } catch (redisError: unknown) {
      logger.error(
        `[RedisCache] redis read failed for key "${key}": ${formatError(redisError)}`,
      );
    }
  }

  const hydrated = await hydrateFn();
  if (hydrated === null) {
    return null;
  }

  if (l1Cache !== undefined) {
    l1Cache.set(key, hydrated);
  }

  if (redis.isAvailable()) {
    try {
      const wrote = await redis.set(key, JSON.stringify(hydrated), ttlSeconds);
      if (!wrote) {
        logger.warn(`[RedisCache] failed to populate redis key "${key}" after hydration`);
      }
    } catch (writeError: unknown) {
      logger.error(
        `[RedisCache] redis populate error for key "${key}": ${formatError(writeError)}`,
      );
    }
  }

  return hydrated;
}

// writes l1 -> redis -> backing store (persistFn); never skips backing persistence if redis fails
export async function writeThrough<T>(
  key: string,
  ttlSeconds: number,
  value: T,
  persistFn: (val: T) => Promise<boolean>,
  l1Cache?: L1CacheWritable<T>,
): Promise<boolean> {
  if (l1Cache !== undefined) {
    l1Cache.set(key, value);
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const wrote = await redis.set(key, JSON.stringify(value), ttlSeconds);
      if (!wrote) {
        logger.warn(`[RedisCache] writeThrough redis.set returned false for key "${key}"`);
      }
    } catch (redisError: unknown) {
      logger.error(
        `[RedisCache] writeThrough redis error for key "${key}": ${formatError(redisError)}`,
      );
    }
  }

  try {
    return await persistFn(value);
  } catch (persistError: unknown) {
    logger.error(
      `[RedisCache] writeThrough persistFn failed for key "${key}": ${formatError(persistError)}`,
    );
    return false;
  }
}

// removes a key from both l1 cache and redis without ignoring errors silently
export async function invalidate(
  key: string,
  l1Cache?: L1CacheDeletable,
): Promise<void> {
  if (l1Cache !== undefined) {
    if (typeof l1Cache.delete === 'function') {
      l1Cache.delete(key);
    } else if (typeof l1Cache.del === 'function') {
      l1Cache.del(key);
    }
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      await redis.del(key);
    } catch (redisError: unknown) {
      logger.error(
        `[RedisCache] invalidate redis error for key "${key}": ${formatError(redisError)}`,
      );
    }
  }
}
