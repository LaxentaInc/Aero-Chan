import { GuildMember } from 'discord.js';
import type { Collection, Document } from 'mongodb';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { BaseModule, ModuleConfig } from '../BaseModule';
import logManager from '../logManager';

export interface MassJoinConfig extends ModuleConfig {
  joinsLimit: number;
  timeWindow: number;
  action: 'kick' | 'ban' | 'none';
  notifyOwner: boolean;
}

interface MassJoinDoc extends Document {
  guildId: string;
  config: Partial<MassJoinConfig>;
  lastUpdated?: Date;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// mass-join raid detector: tracks rolling join timestamps per guild and isolates lockdown cooldowns
class MassJoinModule extends BaseModule<MassJoinConfig> {
  public collection: Collection<MassJoinDoc> | null = null;
  private joinHistory = new Map<string, number[]>();
  private lockdownCooldowns = new Set<string>();

  constructor() {
    super('mass-join-protection');
    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initMongoDB();
    }
  }

  public async initMongoDB(): Promise<void> {
    try {
      this.collection = await getCollection<MassJoinDoc>('mass_join_configs', 'antiraid');
      logger.info(`[${this.moduleName}] connected to MongoDB (shared pool)`);
      await this.syncConfigs();
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] mongodb connection failed: ${formatError(error)}`);
    }
  }

  public async syncConfigs(): Promise<void> {
    if (this.collection === null) return;
    try {
      const defaults = this.getDefaultConfig();
      const dbConfigs = await this.collection.find({}).toArray();
      for (const dbConfig of dbConfigs) {
        const merged = this.validateConfig({ ...defaults, ...dbConfig.config });
        this.setCache(dbConfig.guildId, merged);
      }
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] config sync failed: ${formatError(error)}`);
    }
  }

  private getDefaultConfig(): MassJoinConfig {
    return {
      enabled: true,
      joinsLimit: 10,
      timeWindow: 10,
      action: 'kick',
      notifyOwner: true,
    };
  }

  private validateConfig(config: Partial<MassJoinConfig>): MassJoinConfig {
    const defaults = this.getDefaultConfig();
    const validated: MassJoinConfig = {
      ...defaults,
      ...config,
    };
    if (validated.joinsLimit < 2) validated.joinsLimit = 2;
    if (validated.timeWindow < 2) validated.timeWindow = 2;
    if (!['kick', 'ban', 'none'].includes(validated.action)) {
      validated.action = 'kick';
    }
    return validated;
  }

  public getConfig(guildId: string): MassJoinConfig {
    const cached = this.configs.get(guildId);
    const defaults = this.getDefaultConfig();
    if (cached === undefined) {
      this.setCache(guildId, defaults);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] background config hydration failed for ${guildId}: ${formatError(err)}`,
        );
      });
      return defaults;
    }
    return { ...defaults, ...cached };
  }

  public override async getConfigAsync(guildId: string): Promise<MassJoinConfig> {
    const defaults = this.getDefaultConfig();
    const key = REDIS_KEYS.cfg('massjoin', guildId);

    const resolved = await getOrHydrate<MassJoinConfig>(
      key,
      REDIS_TTL.CONFIG,
      async () => {
        if (this.collection !== null) {
          try {
            const doc = await this.collection.findOne({ guildId });
            if (doc !== null) {
              return this.validateConfig({ ...defaults, ...doc.config });
            }
          } catch (error: unknown) {
            logger.error(
              `[${this.moduleName}] mongodb findOne failed for ${guildId}: ${formatError(error)}`,
            );
          }
        }
        return defaults;
      },
      {
        get: () => this.configs.get(guildId),
        set: (_k: string, val: MassJoinConfig) => {
          this.setCache(guildId, val);
        },
      },
    );

    const validated = this.validateConfig({ ...defaults, ...(resolved ?? {}) });
    this.setCache(guildId, validated);
    return validated;
  }

  // merges and persists config to l1, redis (aero:cfg:massjoin:{guildId}), and mongodb (mass_join_configs)
  public async updateConfig(
    guildId: string,
    newConfig: Partial<MassJoinConfig>,
  ): Promise<boolean> {
    const current = this.getConfig(guildId);
    const validated = this.validateConfig({ ...current, ...newConfig });
    this.setCache(guildId, validated);

    const key = REDIS_KEYS.cfg('massjoin', guildId);
    return writeThrough<MassJoinConfig>(
      key,
      REDIS_TTL.CONFIG,
      validated,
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
            `[${this.moduleName}] failed updating config in mongodb for ${guildId}: ${formatError(error)}`,
          );
          return false;
        }
      },
    );
  }

  public async handleMemberJoin(member: GuildMember): Promise<void> {
    const guild = member.guild;
    const config = this.getConfig(guild.id);

    if (!config.enabled) return;

    const now = Date.now();
    const history = this.joinHistory.get(guild.id) ?? [];

    const windowMs = config.timeWindow * 1000;
    const recentJoins = history.filter((time) => now - time < windowMs);
    recentJoins.push(now);
    this.joinHistory.set(guild.id, recentJoins);

    if (recentJoins.length > config.joinsLimit) {
      await this.triggerLockdown(member, config, recentJoins.length);
    }
  }

  private async triggerLockdown(
    member: GuildMember,
    config: MassJoinConfig,
    count: number,
  ): Promise<void> {
    const guild = member.guild;

    // apply configured action to raiding joiner while throttling duplicate alerts via lockdownCooldowns set
    if (config.action === 'kick') {
      await member.kick('Mass Join Protection Triggered').catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] failed kicking member ${member.id} in ${guild.id}: ${formatError(err)}`,
        );
      });
    } else if (config.action === 'ban') {
      await member.ban({ reason: 'Mass Join Protection Triggered' }).catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] failed banning member ${member.id} in ${guild.id}: ${formatError(err)}`,
        );
      });
    }

    if (this.lockdownCooldowns.has(guild.id)) return;
    this.lockdownCooldowns.add(guild.id);
    const cooldownTimer = setTimeout(() => {
      this.lockdownCooldowns.delete(guild.id);
    }, 60_000);
    cooldownTimer.unref();

    const embed = createPlainEmbed({
      title: 'Mass Join Detected',
      description: `Detected **${String(count)}** joins in the last **${String(config.timeWindow)}** seconds in **${guild.name}**.`,
      fields: [
        { name: 'Action Taken', value: config.action.toUpperCase(), inline: true },
        {
          name: 'Threshold',
          value: `${String(config.joinsLimit)} joins / ${String(config.timeWindow)}s`,
          inline: true,
        },
      ],
      footer: 'Mass Join Protection | Use /antiraid panel',
      timestamp: true,
    });

    await logManager.logAlert(guild, { embed });
    await logManager.log(guild, 'MASS_JOIN_DETECTED', {
      target: member.user,
      description: `Mass join threshold exceeded (${String(count)} joins in ${String(config.timeWindow)}s)`,
      fields: [
        { name: 'Action', value: config.action.toUpperCase(), inline: true },
        { name: 'Limit', value: String(config.joinsLimit), inline: true },
      ],
    });

    if (config.notifyOwner) {
      try {
        const owner = await guild.fetchOwner();
        await owner.send({ embeds: [embed] }).catch((err: unknown) => {
          logger.warn(
            `[${this.moduleName}] could not dm owner of ${guild.id}: ${formatError(err)}`,
          );
        });
      } catch (err: unknown) {
        logger.warn(`[${this.moduleName}] fetchOwner failed in ${guild.id}: ${formatError(err)}`);
      }
    }
  }
}

export default new MassJoinModule();
export { MassJoinModule };
