import type { Collection, Document } from 'mongodb';
import type NodeCache from 'node-cache';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { AMASettings, getDefaultConfig } from './config';

export interface AMAConfigDoc extends Document {
  guildId: string;
  config: Partial<AMASettings>;
  lastUpdated?: Date;
  createdAt?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function initMongoDB(): Promise<{ collection: Collection<AMAConfigDoc> | null }> {
  try {
    const collection = await getCollection<AMAConfigDoc>(
      'mass_action_protection_configs',
      'antiraid',
    );
    logger.info('[mass-action-protection] connected to MongoDB (shared pool)');
    return { collection };
  } catch (error: unknown) {
    logger.error(`[mass-action-protection] mongodb connection failed: ${formatError(error)}`);
    return { collection: null };
  }
}

async function syncConfigs(
  collection: Collection<AMAConfigDoc> | null,
  configs: NodeCache,
): Promise<void> {
  if (collection === null) return;
  try {
    const dbConfigs = await collection.find({}).toArray();
    const defaults = getDefaultConfig();
    for (const dbConfig of dbConfigs) {
      const guildId = dbConfig.guildId;
      const cachedConfig = configs.get<AMASettings>(guildId);
      const fullConfig: AMASettings = {
        ...defaults,
        ...dbConfig.config,
      };
      if (cachedConfig === undefined || JSON.stringify(cachedConfig) !== JSON.stringify(fullConfig)) {
        configs.set(guildId, fullConfig);
      }
    }
  } catch (error: unknown) {
    logger.error(`[mass-action-protection] config sync failed: ${formatError(error)}`);
  }
}

async function getConfigAsync(
  collection: Collection<AMAConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
): Promise<AMASettings> {
  const defaults = getDefaultConfig();
  const key = REDIS_KEYS.cfg('ama', guildId);

  const resolved = await getOrHydrate<AMASettings>(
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
            `[mass-action-protection] mongodb findOne failed for ${guildId}: ${formatError(error)}`,
          );
        }
      }
      return defaults;
    },
    {
      get: () => configs.get<AMASettings>(guildId),
      set: (_k: string, val: AMASettings) => {
        configs.set(guildId, val);
      },
    },
  );

  const finalConfig = { ...defaults, ...(resolved ?? {}) };
  configs.set(guildId, finalConfig);
  return finalConfig;
}

async function createDefaultConfig(
  collection: Collection<AMAConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
  defaultConfig: AMASettings,
): Promise<AMASettings | null> {
  configs.set(guildId, defaultConfig);
  if (collection === null) return defaultConfig;
  try {
    await collection.updateOne(
      { guildId },
      {
        $set: {
          guildId,
          config: defaultConfig,
          lastUpdated: new Date(),
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    return defaultConfig;
  } catch (error: unknown) {
    logger.error(`[mass-action-protection] failed to create default config: ${formatError(error)}`);
    return defaultConfig;
  }
}

async function updateConfig(
  collection: Collection<AMAConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
  newConfig: Partial<AMASettings>,
): Promise<boolean> {
  const defaults = getDefaultConfig();
  let currentConfig = configs.get<Partial<AMASettings>>(guildId);

  if (currentConfig === undefined && collection !== null) {
    try {
      const doc = await collection.findOne({ guildId });
      if (doc !== null) {
        currentConfig = doc.config;
      }
    } catch (error: unknown) {
      logger.error(
        `[mass-action-protection] failed reading current config for ${guildId}: ${formatError(error)}`,
      );
    }
  }

  const finalConfig: AMASettings = {
    ...defaults,
    ...(currentConfig ?? {}),
    ...newConfig,
  };
  configs.set(guildId, finalConfig);

  const key = REDIS_KEYS.cfg('ama', guildId);
  return writeThrough<AMASettings>(
    key,
    REDIS_TTL.CONFIG,
    finalConfig,
    async (val) => {
      if (collection === null) {
        return true;
      }
      try {
        await collection.updateOne(
          { guildId },
          {
            $set: {
              guildId,
              config: val,
              lastUpdated: new Date(),
            },
          },
          { upsert: true },
        );
        return true;
      } catch (error: unknown) {
        logger.error(
          `[mass-action-protection] failed updating config for ${guildId}: ${formatError(error)}`,
        );
        return false;
      }
    },
  );
}

export { initMongoDB, syncConfigs, getConfigAsync, createDefaultConfig, updateConfig };
export default {
  initMongoDB,
  syncConfigs,
  getConfigAsync,
  createDefaultConfig,
  updateConfig,
};
