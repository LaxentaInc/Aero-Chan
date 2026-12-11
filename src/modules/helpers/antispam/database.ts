import type { Collection, Document } from 'mongodb';
import type NodeCache from 'node-cache';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { GuildId, UserId } from '../../../types/antiraid';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { AntiSpamSettings, buildTrustedSets, getDefaultConfig } from './config';

export interface AntiSpamConfigDoc extends Document {
  guildId: string;
  config: Partial<AntiSpamSettings>;
  lastUpdated?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// initializes shared mongodb handle for spam protection configs safely
async function initDB(): Promise<{ collection: Collection<AntiSpamConfigDoc> | null }> {
  try {
    const collection = await getCollection<AntiSpamConfigDoc>('spam_protection_config', 'antiraid');
    logger.info('[SpamProtection] connected to MongoDB (shared pool)');
    return { collection };
  } catch (error: unknown) {
    logger.error(`[SpamProtection] mongodb connection failed: ${formatError(error)}`);
    return { collection: null };
  }
}

// synchronizes all spam protection configs from mongodb into l1 cache and trusted sets
async function syncConfigs(
  collection: Collection<AntiSpamConfigDoc> | null,
  configs: NodeCache,
  configLastRefresh: Map<GuildId, number>,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): Promise<void> {
  if (collection === null) return;
  try {
    const dbConfigs = await collection.find({}).toArray();
    const defaults = getDefaultConfig();
    for (const dbConfig of dbConfigs) {
      const guildId = dbConfig.guildId;
      const cachedConfig = configs.get<AntiSpamSettings>(guildId);
      const fullConfig: AntiSpamSettings = {
        ...defaults,
        ...dbConfig.config,
      };
      if (cachedConfig === undefined || JSON.stringify(cachedConfig) !== JSON.stringify(fullConfig)) {
        configs.set(guildId, fullConfig);
        buildTrustedSets(guildId, fullConfig, trustedUsersSets, trustedRolesSets);
        configLastRefresh.set(guildId, Date.now());
      }
    }
  } catch (error: unknown) {
    logger.error(`[SpamProtection] config sync failed: ${formatError(error)}`);
  }
}

// resolves antispam config via l1 -> redis (aero:cfg:antispam:{guildId}) -> mongodb -> defaults
async function getConfigAsync(
  collection: Collection<AntiSpamConfigDoc> | null,
  guildId: GuildId,
  configs: NodeCache,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): Promise<AntiSpamSettings> {
  const defaults = getDefaultConfig();
  const key = REDIS_KEYS.cfg('antispam', guildId);

  const resolved = await getOrHydrate<AntiSpamSettings>(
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
            `[SpamProtection] mongodb findOne failed for ${guildId}: ${formatError(error)}`,
          );
        }
      }
      return defaults;
    },
    {
      get: () => configs.get<AntiSpamSettings>(guildId),
      set: (_cacheKey: string, val: AntiSpamSettings) => {
        configs.set(guildId, val);
      },
    },
  );

  const finalConfig = { ...defaults, ...(resolved ?? {}) };
  configs.set(guildId, finalConfig);
  buildTrustedSets(guildId, finalConfig, trustedUsersSets, trustedRolesSets);
  return finalConfig;
}

// refreshes config for a single guild from mongodb and populates l1 + trusted sets
async function refreshConfig(
  collection: Collection<AntiSpamConfigDoc> | null,
  guildId: GuildId,
  configs: NodeCache,
  configLastRefresh: Map<GuildId, number>,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): Promise<void> {
  if (collection === null) return;
  try {
    const doc = await collection.findOne({ guildId });
    const defaults = getDefaultConfig();
    const fullConfig: AntiSpamSettings = {
      ...defaults,
      ...(doc?.config ?? {}),
    };
    configs.set(guildId, fullConfig);
    buildTrustedSets(guildId, fullConfig, trustedUsersSets, trustedRolesSets);
    configLastRefresh.set(guildId, Date.now());
  } catch (err: unknown) {
    logger.error(`[SpamProtection] config refresh failed for ${guildId}: ${formatError(err)}`);
  }
}

// merges partial updates with defaults and current config, then writes through to l1, redis, and mongodb
async function updateConfig(
  collection: Collection<AntiSpamConfigDoc> | null,
  guildId: GuildId,
  newConfig: Partial<AntiSpamSettings>,
  configs: NodeCache,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): Promise<boolean> {
  const defaults = getDefaultConfig();
  let currentConfig = configs.get<Partial<AntiSpamSettings>>(guildId);

  if (currentConfig === undefined && collection !== null) {
    try {
      const doc = await collection.findOne({ guildId });
      if (doc !== null) {
        currentConfig = doc.config;
      }
    } catch (err: unknown) {
      logger.error(`[SpamProtection] failed loading current config for ${guildId}: ${formatError(err)}`);
    }
  }

  const finalConfig: AntiSpamSettings = {
    ...defaults,
    ...(currentConfig ?? {}),
    ...newConfig,
  };

  configs.set(guildId, finalConfig);
  buildTrustedSets(guildId, finalConfig, trustedUsersSets, trustedRolesSets);

  const key = REDIS_KEYS.cfg('antispam', guildId);
  return writeThrough<AntiSpamSettings>(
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
          `[SpamProtection] failed to update config in mongodb for ${guildId}: ${formatError(error)}`,
        );
        return false;
      }
    },
  );
}

export { initDB, syncConfigs, getConfigAsync, refreshConfig, updateConfig };
export default {
  initDB,
  syncConfigs,
  getConfigAsync,
  refreshConfig,
  updateConfig,
};
