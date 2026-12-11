import { GuildMember, User } from 'discord.js';
import type { Collection } from 'mongodb';
import NodeCache from 'node-cache';
import { GuildId } from '../../../types/antiraid';
import { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import logManager from '../logManager';
import { init as initButtons } from './buttons';
import {
  BotProtectionSettings,
  getDefaultConfig,
  isTrustedUser,
  normalizeBotProtectionConfig,
} from './config';
import {
  BotProtectionConfigDoc,
  createDefaultConfig as createDbDefaultConfig,
  getConfigAsync as fetchConfigAsync,
  initDB,
  syncConfigs as syncDbConfigs,
  updateConfig as updateDbConfig,
} from './database';
import { analyzeBotSuspicion } from './detection';
import {
  BotActionsTaken,
  BotStrippedPermissions,
  BotSuspicionAnalysis,
  logBotKick,
  logPunishmentFailure,
  notifyGoodBotPermissionStrip,
  notifyOwner,
} from './notification';
import { stripBotPermissions } from './permissions';
import { punishUser } from './punishment';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// bot-protection orchestrator: strips permissions from joining bots and removes/punishes suspicious bots
class BotProtectionModule {
  public moduleName = 'bot-protection';
  public configs: NodeCache;
  public collection: Collection<BotProtectionConfigDoc> | null = null;
  public client: ExtendedClient | null = null;

  constructor() {
    this.configs = new NodeCache({ stdTTL: 1800, checkperiod: 300 });
    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initMongoDB();
    }
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    try {
      initButtons(client);
    } catch (err: unknown) {
      logger.error(`[${this.moduleName}] failed to initialize buttons: ${formatError(err)}`);
    }
  }

  public async initMongoDB(): Promise<void> {
    try {
      const dbResult = await initDB();
      this.collection = dbResult.collection;
      if (this.collection !== null) {
        await this.syncConfigs();
      }
    } catch (err: unknown) {
      logger.error(`[${this.moduleName}] initMongoDB failed cleanly: ${formatError(err)}`);
    }
  }

  public async syncConfigs(): Promise<void> {
    await syncDbConfigs(this.collection, this.configs);
  }

  public getConfig(guildId: GuildId): BotProtectionSettings {
    const cached = this.configs.get<Partial<BotProtectionSettings>>(guildId);
    if (cached === undefined) {
      const defaults = getDefaultConfig();
      this.configs.set(guildId, defaults);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] background config hydration failed for ${guildId}: ${formatError(err)}`,
        );
      });
      return defaults;
    }

    return normalizeBotProtectionConfig(cached);
  }

  public async getConfigAsync(guildId: GuildId): Promise<BotProtectionSettings> {
    return fetchConfigAsync(this.collection, this.configs, guildId);
  }

  public async handleBotJoin(member: GuildMember, inviter: User | null = null): Promise<void> {
    if (!member.user.bot) return;
    const guildId = member.guild.id;
    const config = this.getConfig(guildId);

    if (!config.enabled) return;

    const whitelistedBots = Array.from(
      new Set([...(config.whitelistedBots ?? []), ...(config.whitlistedBots ?? [])]),
    );
    if (whitelistedBots.includes(member.user.id)) {
      return;
    }

    const botData = {
      botId: member.user.id,
      botUsername: member.user.username,
      botCreatedAt: member.user.createdTimestamp,
      botAgeHours: (Date.now() - member.user.createdTimestamp) / (1000 * 60 * 60),
      isVerified: member.user.flags?.has('VerifiedBot') ?? false,
      hasAvatar: member.user.avatar !== null,
      inviterId: inviter?.id ?? null,
      inviterUsername: inviter?.username ?? 'Unknown',
      guildId,
      guildName: member.guild.name,
    };

    const strippedPermissions = (await stripBotPermissions(
      member,
      inviter,
      config,
    )) as BotStrippedPermissions;

    const suspicionAnalysis = (await analyzeBotSuspicion(
      botData,
      config,
    )) as BotSuspicionAnalysis;

    if (suspicionAnalysis.suspicious) {
      await this.handleSuspiciousBot(
        member,
        inviter,
        suspicionAnalysis,
        config,
        strippedPermissions,
      );
    } else {
      await notifyGoodBotPermissionStrip(
        member,
        inviter,
        strippedPermissions,
        botData,
        config,
      );
    }
  }

  public async handleSuspiciousBot(
    member: GuildMember,
    inviter: User | null,
    suspicionData: BotSuspicionAnalysis,
    config: BotProtectionSettings,
    _strippedPermissions: BotStrippedPermissions,
  ): Promise<void> {
    const guild = member.guild;
    const botUser = member.user;

    await logManager.log(guild, 'SUSPICIOUS_BOT', {
      target: botUser,
      description: `Suspicious bot detected: ${botUser.username}`,
      fields: [
        { name: 'Bot', value: `${botUser.username} (${botUser.id})`, inline: true },
        {
          name: 'Added By',
          value: inviter !== null ? `${inviter.username} (${inviter.id})` : 'Unknown',
          inline: true,
        },
        { name: 'Reasons', value: suspicionData.reasons.join(', ') || 'N/A', inline: false },
      ],
    });

    const actionsTaken: BotActionsTaken = {
      botKicked: false,
      botBanned: false,
      userPunished: false,
      punishmentTypes: [],
      errors: [],
    };

    for (const action of config.punishmentActions) {
      try {
        if (action === 'kick_bot') {
          await member.kick(`Suspicious bot - ${suspicionData.reasons.join(', ')}`);
          actionsTaken.botKicked = true;
        } else if (action === 'ban_bot') {
          await member.ban({
            reason: `Suspicious bot - ${suspicionData.reasons.join(', ')}`,
            deleteMessageSeconds: 0,
          });
          actionsTaken.botBanned = true;
        }
      } catch (error: unknown) {
        logger.error(`[${this.moduleName}] failed to ${action}: ${formatError(error)}`);
        actionsTaken.errors.push(`${action}: ${formatError(error)}`);
      }
    }

    try {
      if (inviter !== null && config.punishAdders && !isTrustedUser(inviter, guild, config)) {
        const punishmentResults = (await punishUser(
          inviter,
          guild,
          config,
          suspicionData,
          (g: unknown, u: unknown, m: unknown, sd: unknown, errMsg: string) =>
            logPunishmentFailure(
              g as typeof guild,
              u as User,
              m as GuildMember,
              sd as BotSuspicionAnalysis,
              errMsg,
            ),
        )) as { punished: boolean; punishmentTypes: string[]; errors?: string[] };

        actionsTaken.userPunished = punishmentResults.punished;
        actionsTaken.punishmentTypes = punishmentResults.punishmentTypes;
        if (Array.isArray(punishmentResults.errors)) {
          actionsTaken.errors = [...actionsTaken.errors, ...punishmentResults.errors];
        }
      }

      if (config.notifyOwner) {
        await notifyOwner(guild, botUser, inviter, suspicionData, actionsTaken);
      }

      if (config.logActions) {
        await logBotKick(guild, botUser, inviter, suspicionData, config, actionsTaken);
      }
    } catch (error: unknown) {
      logger.error(
        `[${this.moduleName}] error handling suspicious bot outcome: ${formatError(error)}`,
      );
    }
  }

  public async createDefaultConfig(guildId: GuildId): Promise<BotProtectionSettings | null> {
    return createDbDefaultConfig(this.collection, guildId, getDefaultConfig(), this.configs);
  }

  public async updateConfig(
    guildId: GuildId,
    newConfig: Partial<BotProtectionSettings>,
  ): Promise<boolean> {
    return updateDbConfig(this.collection, guildId, newConfig, this.configs);
  }

  public getStatus(guildId: GuildId): Record<string, unknown> {
    const config = this.getConfig(guildId);
    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      autoKickBots: config.autoKickBots,
      punishAdders: config.punishAdders,
      config,
      isConnectedToMongoDB: this.collection !== null,
      lastSync: new Date().toISOString(),
    };
  }

  public async toggleModule(guildId: GuildId, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled });
  }

  public async disable(guildId: GuildId): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }

  public shutdown(): Promise<void> {
    this.configs.close();
    return Promise.resolve();
  }
}

export default new BotProtectionModule();
export { BotProtectionModule };
