import type { Collection, Document } from 'mongodb';
import type NodeCache from 'node-cache';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import {
  BotProtectionSettings,
  getDefaultConfig,
  normalizeBotProtectionConfig,
} from './config';

export interface BotProtectionConfigDoc extends Document {
  guildId: string;
  config: Partial<BotProtectionSettings>;
  lastUpdated?: Date;
  createdAt?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function initDB(): Promise<{ collection: Collection<BotProtectionConfigDoc> | null }> {
  try {
    const collection = await getCollection<BotProtectionConfigDoc>(
      'bot_protection_configs',
      'antiraid',
    );
    logger.info('[bot-protection] connected to MongoDB (shared pool)');
    return { collection };
  } catch (error: unknown) {
    logger.error(`[bot-protection] mongodb connection failed: ${formatError(error)}`);
    return { collection: null };
  }
}

async function syncConfigs(
  collection: Collection<BotProtectionConfigDoc> | null,
  configs: NodeCache,
): Promise<void> {
  if (collection === null) return;
  try {
    const dbConfigs = await collection.find({}).toArray();
    for (const dbConfig of dbConfigs) {
      const guildId = dbConfig.guildId;
      const finalConfig = normalizeBotProtectionConfig(dbConfig.config);

      if (dbConfig.config.enabled === undefined) {
        await collection.updateOne(
          { guildId },
          {
            $set: {
              config: finalConfig,
              lastUpdated: new Date(),
            },
          },
        );
      }

      const cachedConfig = configs.get<BotProtectionSettings>(guildId);
      if (cachedConfig === undefined || JSON.stringify(cachedConfig) !== JSON.stringify(finalConfig)) {
        configs.set(guildId, finalConfig);
      }
    }
  } catch (error: unknown) {
    logger.error(`[bot-protection] config sync failed: ${formatError(error)}`);
  }
}

async function getConfigAsync(
  collection: Collection<BotProtectionConfigDoc> | null,
  configs: NodeCache,
  guildId: string,
): Promise<BotProtectionSettings> {
  const key = REDIS_KEYS.cfg('bot-protection', guildId);

  const resolved = await getOrHydrate<BotProtectionSettings>(
    key,
    REDIS_TTL.CONFIG,
    async () => {
      if (collection !== null) {
        try {
          const doc = await collection.findOne({ guildId });
          if (doc !== null) {
            return normalizeBotProtectionConfig(doc.config);
          }
        } catch (error: unknown) {
          logger.error(
            `[bot-protection] mongodb findOne failed for ${guildId}: ${formatError(error)}`,
          );
        }
      }
      return getDefaultConfig();
    },
    {
      get: () => configs.get<BotProtectionSettings>(guildId),
      set: (_k: string, val: BotProtectionSettings) => {
        configs.set(guildId, val);
      },
    },
  );

  const normalized = normalizeBotProtectionConfig(resolved ?? undefined);
  configs.set(guildId, normalized);
  return normalized;
}

async function updateConfig(
  collection: Collection<BotProtectionConfigDoc> | null,
  guildId: string,
  newConfig: Partial<BotProtectionSettings>,
  configs: NodeCache,
): Promise<boolean> {
  let current = configs.get<Partial<BotProtectionSettings>>(guildId);

  if (current === undefined && collection !== null) {
    try {
      const doc = await collection.findOne({ guildId });
      if (doc !== null) {
        current = doc.config;
      }
    } catch (error: unknown) {
      logger.error(
        `[bot-protection] failed loading current config for ${guildId}: ${formatError(error)}`,
      );
    }
  }

  const merged = normalizeBotProtectionConfig({
    ...(current ?? {}),
    ...newConfig,
  });
  configs.set(guildId, merged);

  const key = REDIS_KEYS.cfg('bot-protection', guildId);
  return writeThrough<BotProtectionSettings>(
    key,
    REDIS_TTL.CONFIG,
    merged,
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
          `[bot-protection] failed updating config in mongodb for ${guildId}: ${formatError(error)}`,
        );
        return false;
      }
    },
  );
}

async function createDefaultConfig(
  collection: Collection<BotProtectionConfigDoc> | null,
  guildId: string,
  defaultConfig: BotProtectionSettings,
  configs: NodeCache,
): Promise<BotProtectionSettings | null> {
  const normalized = normalizeBotProtectionConfig(defaultConfig);
  configs.set(guildId, normalized);
  if (collection === null) return normalized;
  try {
    await collection.updateOne(
      { guildId },
      {
        $set: {
          guildId,
          config: normalized,
          lastUpdated: new Date(),
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    return normalized;
  } catch (error: unknown) {
    logger.error(`[bot-protection] failed to create default config: ${formatError(error)}`);
    return normalized;
  }
}

export { initDB, syncConfigs, getConfigAsync, updateConfig, createDefaultConfig };
export default {
  initDB,
  syncConfigs,
  getConfigAsync,
  updateConfig,
  createDefaultConfig,
};
