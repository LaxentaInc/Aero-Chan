import type { Collection, Document } from 'mongodb';
import type NodeCache from 'node-cache';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { APASettings, getDefaultConfig } from './config';

export interface APAConfigDoc extends Document {
  guildId: string;
  config: Partial<APASettings>;
  lastUpdated?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// manages apa mongodb persistence alongside redis-first cache operations
class APADatabase {
  public collection: Collection<APAConfigDoc> | null = null;
  public moduleName = 'APA';

  public async connect(): Promise<boolean> {
    try {
      this.collection = await getCollection<APAConfigDoc>('apa_configs', 'antiraid');
      logger.info(`[${this.moduleName}] connected to MongoDB (shared pool)`);
      return true;
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] mongodb connection failed: ${formatError(error)}`);
      return false;
    }
  }

  public async getAllConfigs(): Promise<APAConfigDoc[]> {
    if (this.collection === null) return [];
    try {
      return await this.collection.find({}).toArray();
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] failed to fetch configs: ${formatError(error)}`);
      return [];
    }
  }

  public async getConfigAsync(guildId: string, configs: NodeCache): Promise<APASettings> {
    const defaults = getDefaultConfig();
    const key = REDIS_KEYS.cfg('apa', guildId);

    const resolved = await getOrHydrate<APASettings>(
      key,
      REDIS_TTL.CONFIG,
      async () => {
        if (this.collection !== null) {
          try {
            const doc = await this.collection.findOne({ guildId });
            if (doc !== null) {
              return { ...defaults, ...doc.config };
            }
          } catch (err: unknown) {
            logger.error(
              `[${this.moduleName}] mongodb findOne failed for ${guildId}: ${formatError(err)}`,
            );
          }
        }
        return defaults;
      },
      {
        get: () => configs.get<APASettings>(guildId),
        set: (_k: string, val: APASettings) => {
          configs.set(guildId, val);
        },
      },
    );

    const merged = { ...defaults, ...(resolved ?? {}) };
    configs.set(guildId, merged);
    return merged;
  }

  public async updateConfig(
    guildId: string,
    mergedConfig: APASettings,
  ): Promise<boolean> {
    const key = REDIS_KEYS.cfg('apa', guildId);
    return writeThrough<APASettings>(
      key,
      REDIS_TTL.CONFIG,
      mergedConfig,
      async (val) => {
        if (this.collection === null) {
          return true;
        }
        try {
          await this.collection.updateOne(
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
            `[${this.moduleName}] failed to update config for ${guildId}: ${formatError(error)}`,
          );
          return false;
        }
      },
    );
  }

  public isConnected(): boolean {
    return this.collection !== null;
  }

  public close(): Promise<void> {
    this.collection = null;
    return Promise.resolve();
  }
}

export default new APADatabase();
