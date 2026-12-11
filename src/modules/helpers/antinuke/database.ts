import type { Collection, Document } from 'mongodb';
import type NodeCache from 'node-cache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { AntiNukeSettings, getDefaultConfig } from './config';
import { loadConfig as loadLocalConfig, saveConfig as saveLocalConfig } from './storage';

export interface AntiNukeConfigDoc extends Document {
  guildId: string;
  config: Partial<AntiNukeSettings>;
  updated?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// initializes the shared mongodb collection for antinuke configs without throwing on connection errors
async function initMongoDB(): Promise<{ collection: Collection<AntiNukeConfigDoc> | null }> {
  try {
    const collection = await getCollection<AntiNukeConfigDoc>('antinuke_config', 'antiraid');
    logger.info('[AntiNuke] connected to MongoDB (shared pool)');
    return { collection };
  } catch (error: unknown) {
    logger.error(`[AntiNuke] mongodb connection failed: ${formatError(error)}`);
    return { collection: null };
  }
}

// synchronizes antinuke guild configurations from mongodb into l1 cache and redis
async function syncConfigs(
  collection: Collection<AntiNukeConfigDoc> | null,
  configs: NodeCache,
): Promise<void> {
  if (collection === null) return;
  try {
    const defaults = getDefaultConfig();
    const dbConfigs = await collection.find({}).toArray();
    for (const dbConfig of dbConfigs) {
      const merged: AntiNukeSettings = {
        ...defaults,
        ...dbConfig.config,
      };
      configs.set(dbConfig.guildId, merged);
    }
  } catch (error: unknown) {
    logger.error(`[AntiNuke] config sync failed: ${formatError(error)}`);
  }
}

// resolves antinuke config via l1 -> redis -> mongodb -> local json -> defaults
async function getConfigAsync(
  collection: Collection<AntiNukeConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
): Promise<AntiNukeSettings> {
  const defaults = getDefaultConfig();
  const key = REDIS_KEYS.cfg('antinuke', guildId);

  const resolved = await getOrHydrate<AntiNukeSettings>(
    key,
    REDIS_TTL.CONFIG,
    async () => {
      if (collection !== null) {
        try {
          const doc = await collection.findOne({ guildId });
          if (doc !== null) {
            return { ...defaults, ...doc.config };
          }
        } catch (error: unknown) {
          logger.error(
            `[AntiNuke] mongodb findOne failed for guild ${guildId}: ${formatError(error)}`,
          );
        }
      }

      const local = loadLocalConfig(guildId);
      if (local !== null) {
        return { ...defaults, ...local };
      }

      return defaults;
    },
    {
      get: (cacheKey: string) => configs.get<AntiNukeSettings>(cacheKey.split(':').pop() ?? guildId),
      set: (cacheKey: string, val: AntiNukeSettings) => {
        configs.set(cacheKey.split(':').pop() ?? guildId, val);
      },
    },
  );

  const finalConfig = { ...defaults, ...(resolved ?? {}) };
  configs.set(guildId, finalConfig);
  return finalConfig;
}

// merges partial updates with defaults and current config, then writes through to l1, redis, mongo, and json
async function updateConfig(
  collection: Collection<AntiNukeConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
  newConfig: Partial<AntiNukeSettings>,
): Promise<boolean> {
  const defaults = getDefaultConfig();
  let currentConfig = configs.get<Partial<AntiNukeSettings>>(guildId);

  if (currentConfig === undefined && collection !== null) {
    try {
      const doc = await collection.findOne({ guildId });
      if (doc !== null) {
        currentConfig = doc.config;
      }
    } catch (error: unknown) {
      logger.error(
        `[AntiNuke] failed reading current config from mongodb for ${guildId}: ${formatError(error)}`,
      );
    }
  }

  if (currentConfig === undefined) {
    const local = loadLocalConfig(guildId);
    if (local !== null) {
      currentConfig = local;
    }
  }

  const mergedConfig: AntiNukeSettings = {
    ...defaults,
    ...(currentConfig ?? {}),
    ...newConfig,
  };

  configs.set(guildId, mergedConfig);

  const key = REDIS_KEYS.cfg('antinuke', guildId);
  return writeThrough<AntiNukeSettings>(
    key,
    REDIS_TTL.CONFIG,
    mergedConfig,
    async (val) => {
      let mongoOk = false;
      if (collection !== null) {
        try {
          await collection.updateOne(
            { guildId },
            {
              $set: {
                guildId,
                config: val,
                updated: new Date(),
              },
            },
            { upsert: true },
          );
          mongoOk = true;
        } catch (error: unknown) {
          logger.error(
            `[AntiNuke] failed to update config in mongodb for ${guildId}: ${formatError(error)}`,
          );
        }
      }
      const localOk = saveLocalConfig(guildId, val);
      return mongoOk || localOk;
    },
  );
}

export { initMongoDB, syncConfigs, getConfigAsync, updateConfig };
export default {
  initMongoDB,
  syncConfigs,
  getConfigAsync,
  updateConfig,
};
