import { Guild, GuildMember, Message, PermissionFlagsBits } from 'discord.js';
import type { Collection } from 'mongodb';
import NodeCache from 'node-cache';
import { GuildId, UserId } from '../../../types/antiraid';
import { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import logManager from '../logManager';
import { init as initButtons } from './buttons';
import {
  AntiSpamSettings,
  buildTrustedSets,
  getDefaultConfig,
  hasAdminPermissions,
  isWhitelisted,
} from './config';
import {
  AntiSpamConfigDoc,
  getConfigAsync as fetchConfigAsync,
  initDB,
  syncConfigs as syncDbConfigs,
  updateConfig as updateDbConfig,
} from './database';
import {
  checkImageSpam,
  checkLinkSpamFast,
  checkMessageSpam,
  checkWebhookSpam,
} from './detection';
import {
  notifyPunishment,
  notifyTrustedSpam,
  notifyWebhookSpam,
  sendWarnings,
} from './notification';
import {
  executePunishment,
  executeWarningTimeout,
  SpamPunishmentContext,
  SpamViolation,
} from './punishment';
import {
  clearCache,
  getUserActivity,
  getUserStrikes,
  resetUserStrikes,
  trackMessage,
} from './tracking';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// antispam orchestrator: detects message, link, image, and webhook spam while guarding null webhook members
class SpamProtection {
  public moduleName = 'AntiSpam';
  public client: ExtendedClient | null;
  public db: Collection<AntiSpamConfigDoc> | null = null;
  public configs: NodeCache;
  public userActivity: NodeCache;
  public punishmentLocks: NodeCache;
  public recentNotifications: NodeCache;
  public strikeCooldowns: NodeCache;
  public pendingDeletes: Map<string, Set<string>>;
  public deleteTimers: Map<string, NodeJS.Timeout>;
  public configLastRefresh: Map<GuildId, number>;
  public trustedUsersSets: Map<GuildId, Set<UserId>>;
  public trustedRolesSets: Map<GuildId, Set<string>>;
  public stats: Record<string, number>;
  public linkRegex: RegExp;
  public discordInviteRegex: RegExp;

  constructor(client: ExtendedClient | null = null) {
    this.client = client;
    this.configs = new NodeCache({ stdTTL: 3600, checkperiod: 600 });
    this.userActivity = new NodeCache({ stdTTL: 300, checkperiod: 30 });
    this.punishmentLocks = new NodeCache({ stdTTL: 10, checkperiod: 2 });
    this.recentNotifications = new NodeCache({ stdTTL: 300, checkperiod: 60 });
    this.strikeCooldowns = new NodeCache({ stdTTL: 5, checkperiod: 1 });
    this.pendingDeletes = new Map();
    this.deleteTimers = new Map();
    this.configLastRefresh = new Map();
    this.trustedUsersSets = new Map();
    this.trustedRolesSets = new Map();
    this.stats = {
      messagesDeleted: 0,
      usersWarned: 0,
      usersPunished: 0,
      messagesProcessed: 0,
      trustedUsersBypassed: 0,
    };
    this.linkRegex = /(https?:\/\/[^\s]+)/gi;
    this.discordInviteRegex = /(discord\.gg|discord\.com\/invite|discordapp\.com\/invite)\/[a-zA-Z0-9]+/gi;

    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initDB();
    }
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    try {
      initButtons(client);
    } catch (err: unknown) {
      logger.error(`[SpamProtection] failed to initialize buttons: ${formatError(err)}`);
    }
  }

  public async initDB(): Promise<void> {
    try {
      const { collection } = await initDB();
      this.db = collection;
      if (collection !== null) {
        await this.syncConfigs();
      }
    } catch (err: unknown) {
      logger.error(`[SpamProtection] initDB failed cleanly: ${formatError(err)}`);
    }
  }

  public getConfig(guildId: GuildId): AntiSpamSettings {
    const cached = this.configs.get<Partial<AntiSpamSettings>>(guildId);
    const defaults = getDefaultConfig();

    if (cached === undefined) {
      this.configs.set(guildId, defaults);
      buildTrustedSets(guildId, defaults, this.trustedUsersSets, this.trustedRolesSets);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(
          `[SpamProtection] background config hydration failed for ${guildId}: ${formatError(err)}`,
        );
      });
      return defaults;
    }

    return { ...defaults, ...cached };
  }

  public async getConfigAsync(guildId: GuildId): Promise<AntiSpamSettings> {
    return fetchConfigAsync(
      this.db,
      guildId,
      this.configs,
      this.trustedUsersSets,
      this.trustedRolesSets,
    );
  }

  public async updateConfig(
    guildId: GuildId,
    config: Partial<AntiSpamSettings>,
  ): Promise<boolean> {
    return updateDbConfig(
      this.db,
      guildId,
      config,
      this.configs,
      this.trustedUsersSets,
      this.trustedRolesSets,
    );
  }

  public async syncConfigs(): Promise<void> {
    await syncDbConfigs(
      this.db,
      this.configs,
      this.configLastRefresh,
      this.trustedUsersSets,
      this.trustedRolesSets,
    );
  }

  public getStatus(guildId: GuildId): Record<string, unknown> {
    const config = this.getConfig(guildId);
    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      config,
      stats: this.stats,
      isConnectedToMongoDB: this.db !== null,
    };
  }

  public async toggleModule(guildId: GuildId, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled });
  }

  public async disable(guildId: GuildId): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }

  public async handleMessage(message: Message): Promise<void> {
    this.stats.messagesProcessed += 1;

    if (message.guild === null || message.system) return;
    const isWebhook = message.webhookId !== null && message.webhookId.length > 0;
    if (message.author.bot && !isWebhook) return;

    const guild = message.guild;
    const config = this.getConfig(guild.id);
    if (!config.enabled) return;

    const botMember = guild.members.me;
    if (botMember === null) return;

    const member: GuildMember | null = message.member;

    // guard null member on webhook messages so role checks never throw
    if (member !== null) {
      if (hasAdminPermissions(member)) {
        return;
      }
      if (botMember.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
        return;
      }
    }

    if (!botMember.permissions.has(PermissionFlagsBits.ManageMessages)) {
      return;
    }

    const isTrusted =
      member !== null &&
      isWhitelisted(member, guild.id, config, this.trustedUsersSets, this.trustedRolesSets);
    if (isTrusted) {
      this.stats.trustedUsersBypassed += 1;
    }

    const lockKey = `${guild.id}:${message.author.id}`;
    if (this.punishmentLocks.has(lockKey)) {
      const lockTime = this.punishmentLocks.get<number>(lockKey) ?? 0;
      if (Date.now() - lockTime < config.punishmentLockTime) {
        if (config.deleteSpamMessages) {
          this.scheduleDelete(message.channel.id, message.id);
        }
        return;
      }
      this.punishmentLocks.del(lockKey);
    }

    trackMessage(this.userActivity, guild.id, message.author.id, message, config);

    const violations: SpamViolation[] = [];
    if (config.messageSpamEnabled) {
      const msgSpam = checkMessageSpam(this.userActivity, guild.id, message.author.id, config);
      if (msgSpam !== null) {
        violations.push({ type: 'message_spam', data: msgSpam });
      }
    }
    if (config.linkSpamEnabled) {
      const linkSpam = checkLinkSpamFast(message, config, this.linkRegex);
      if (linkSpam !== null) {
        violations.push({ type: 'link_spam', data: linkSpam });
      }
    }
    if (config.imageSpamEnabled && message.attachments.size > 0) {
      const imageSpam = checkImageSpam(message, this.userActivity, config);
      if (imageSpam !== null) {
        violations.push({ type: 'image_spam', data: imageSpam });
      }
    }
    if (config.webhookSpamEnabled && isWebhook) {
      const webhookSpam = checkWebhookSpam(this.userActivity, guild.id, message.author.id, config);
      if (webhookSpam !== null) {
        violations.push({ type: 'webhook_spam', data: webhookSpam });
      }
    }

    if (violations.length > 0) {
      const guildMessage = message as Message & { guild: Guild };
      if (isTrusted) {
        await this.handleTrustedViolations(guildMessage, violations, config);
      } else {
        await this.handleViolations(guildMessage, violations, config);
      }
    }
  }

  public async handleViolations(
    message: Message & { guild: Guild },
    violations: SpamViolation[],
    config: AntiSpamSettings,
  ): Promise<void> {
    const guildId = message.guild.id;
    const userId = message.author.id;
    const lockKey = `${guildId}:${userId}`;

    if (this.punishmentLocks.has(lockKey)) {
      const lockTime = this.punishmentLocks.get<number>(lockKey) ?? 0;
      if (Date.now() - lockTime < config.punishmentLockTime) {
        if (config.deleteSpamMessages) {
          this.scheduleDelete(message.channel.id, message.id);
        }
        return;
      }
    }

    if (config.deleteSpamMessages) {
      const activity = getUserActivity(this.userActivity, guildId, userId) as {
        messages: { messageId: string; timestamp: number; channelId: string }[];
      };

      const linkViolation = violations.find((v) => v.type === 'link_spam');
      const isContentViolation = violations.some((v) =>
        ['image_spam', 'webhook_spam'].includes(v.type),
      );
      const isMessageSpam = violations.some((v) => v.type === 'message_spam');

      if (linkViolation !== undefined) {
        try {
          const detectedLinks = Array.isArray(linkViolation.data.links)
            ? linkViolation.data.links
            : typeof linkViolation.data.links === 'string'
              ? [linkViolation.data.links]
              : [];

          const recentChannelMessages = await message.channel.messages.fetch({ limit: 50 });
          const matchingMessages: string[] = [];
          for (const [msgId, msg] of recentChannelMessages) {
            if (msg.author.id !== userId) continue;
            const msgContent = msg.content.toLowerCase();
            if (detectedLinks.some((link) => msgContent.includes(link.toLowerCase()))) {
              matchingMessages.push(msgId);
            }
          }
          if (matchingMessages.length === 0) {
            matchingMessages.push(message.id);
          }
          for (const msgId of matchingMessages) {
            this.scheduleDelete(message.channel.id, msgId);
          }
        } catch (err: unknown) {
          logger.error(
            `[SpamProtection] failed fetching messages for link cleanup: ${formatError(err)}`,
          );
          this.scheduleDelete(message.channel.id, message.id);
        }
      } else if (isContentViolation) {
        const timeWindow = config.messageTimeWindow * 1000;
        const now = Date.now();
        const messagesToDelete = activity.messages
          .filter((m) => now - m.timestamp <= timeWindow && m.channelId === message.channel.id)
          .map((m) => m.messageId)
          .filter((id) => id.length > 0);
        if (!messagesToDelete.includes(message.id)) {
          messagesToDelete.push(message.id);
        }
        for (const msgId of messagesToDelete) {
          this.scheduleDelete(message.channel.id, msgId);
        }
      } else if (isMessageSpam) {
        const timeWindow = config.messageTimeWindow * 1000;
        const now = Date.now();
        const recentMessages = activity.messages
          .filter((m) => now - m.timestamp <= timeWindow && m.channelId === message.channel.id)
          .map((m) => m.messageId)
          .filter((id) => id.length > 0);
        if (recentMessages.length > 1) {
          const messagesToDelete = recentMessages.slice(0, -1);
          for (const msgId of messagesToDelete) {
            this.scheduleDelete(message.channel.id, msgId);
          }
        }
      }
    }

    const activity = getUserActivity(this.userActivity, guildId, userId) as {
      strikes: number;
      lastViolation: number;
    };

    const linkViolation = violations.find((v) => v.type === 'link_spam');
    const isInstantLinkPunishment =
      linkViolation !== undefined && config.linkAction === 'instant';

    // webhook messages have message.member === null: log/mitigate without invoking GuildMember APIs
    if (message.member === null) {
      if (message.webhookId !== null && message.webhookId.length > 0) {
        await notifyWebhookSpam(message.guild, message.channel.id, message.webhookId, violations);
      }
      return;
    }

    const context: SpamPunishmentContext = {
      guild: message.guild,
      channel: message.channel as unknown as SpamPunishmentContext['channel'],
    };

    if (isInstantLinkPunishment) {
      this.punishmentLocks.set(lockKey, Date.now());
      activity.strikes = 0;
      activity.lastViolation = 0;
      await executePunishment(
        context,
        message.member,
        violations,
        config,
        this.stats,
        (ctx, tm, viols, cfg) => notifyPunishment(ctx, tm, viols, cfg, this.recentNotifications),
      );
      return;
    }

    const cooldownKey = `${guildId}:${userId}`;
    const lastStrikeTime = this.strikeCooldowns.get<number>(cooldownKey) ?? 0;
    if (Date.now() - lastStrikeTime < 3000) {
      return;
    }

    activity.strikes += 1;
    activity.lastViolation = Date.now();
    this.strikeCooldowns.set(cooldownKey, Date.now());

    if (activity.strikes >= config.maxStrikes) {
      this.punishmentLocks.set(lockKey, Date.now());
      activity.strikes = 0;
      activity.lastViolation = 0;
      await executePunishment(
        context,
        message.member,
        violations,
        config,
        this.stats,
        (ctx, tm, viols, cfg) => notifyPunishment(ctx, tm, viols, cfg, this.recentNotifications),
      );
    } else {
      this.stats.usersWarned += 1;
      await executeWarningTimeout(message.member, 'AntiSpam Warning Timeout');
      const currentStrikes = activity.strikes;
      const targetMember = message.member;
      setImmediate(() => {
        void sendWarnings(context, targetMember, violations, currentStrikes, config).catch(
          (err: unknown) => {
            logger.error(`[SpamProtection] sendWarnings failed: ${formatError(err)}`);
          },
        );
      });
    }
  }

  public async handleTrustedViolations(
    message: Message & { guild: Guild },
    violations: SpamViolation[],
    config: AntiSpamSettings,
  ): Promise<void> {
    if (message.member === null) return;
    const context: SpamPunishmentContext = {
      guild: message.guild,
      channel: message.channel as unknown as SpamPunishmentContext['channel'],
    };
    await notifyTrustedSpam(
      context,
      message.member,
      violations,
      config,
      this.recentNotifications,
    ).catch((err: unknown) => {
      logger.error(`[SpamProtection] notifyTrustedSpam failed: ${formatError(err)}`);
    });
  }

  public async addManualStrike(
    context: { guild: Guild; channel: { id: string }; author?: { username: string }; user?: { username: string } },
    targetMember: GuildMember | null | undefined,
    reason: string,
  ): Promise<{ success: boolean; reason?: string; action?: string; strikes?: number; maxStrikes?: number }> {
    if (targetMember === null || targetMember === undefined) {
      return { success: false, reason: 'Target member not found' };
    }
    const guildId = context.guild.id;
    const userId = targetMember.id;
    const config = this.getConfig(guildId);

    const lockKey = `${guildId}:${userId}`;
    if (this.punishmentLocks.has(lockKey)) {
      return { success: false, reason: 'User is already being punished' };
    }

    const activity = getUserActivity(this.userActivity, guildId, userId) as {
      strikes: number;
      lastViolation: number;
    };
    activity.strikes += 1;
    activity.lastViolation = Date.now();
    const moderator = context.author ?? context.user;
    const violations: SpamViolation[] = [
      {
        type: 'manual_warn',
        data: {
          reason,
          moderator: moderator !== undefined ? moderator.username : 'Unknown Admin',
        },
      },
    ];

    const punishmentCtx: SpamPunishmentContext = {
      guild: context.guild,
      channel: context.channel,
    };

    if (activity.strikes >= config.maxStrikes) {
      this.punishmentLocks.set(lockKey, Date.now());
      activity.strikes = 0;
      activity.lastViolation = 0;
      await executePunishment(
        punishmentCtx,
        targetMember,
        violations,
        config,
        this.stats,
        (ctx, tm, viols, cfg) => notifyPunishment(ctx, tm, viols, cfg, this.recentNotifications),
      );
      return {
        success: true,
        action: 'punished',
        strikes: activity.strikes,
        maxStrikes: config.maxStrikes,
      };
    }

    setImmediate(() => {
      void sendWarnings(punishmentCtx, targetMember, violations, activity.strikes, config).catch(
        (err: unknown) => {
          logger.error(`[SpamProtection] manual warn delivery failed: ${formatError(err)}`);
        },
      );
    });
    return {
      success: true,
      action: 'warned',
      strikes: activity.strikes,
      maxStrikes: config.maxStrikes,
    };
  }

  public scheduleDelete(channelId: string, messageId: string): void {
    let channelQueue = this.pendingDeletes.get(channelId);
    if (channelQueue === undefined) {
      channelQueue = new Set();
      this.pendingDeletes.set(channelId, channelQueue);
    }
    channelQueue.add(messageId);

    const existingTimer = this.deleteTimers.get(channelId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      void this.executeBatchDelete(channelId);
    }, 500);
    timer.unref();
    this.deleteTimers.set(channelId, timer);
  }

  public async executeBatchDelete(channelId: string): Promise<void> {
    try {
      const messageIds = this.pendingDeletes.get(channelId);
      if (messageIds === undefined || messageIds.size === 0) return;
      const channel = this.client?.channels.cache.get(channelId);
      if (channel === undefined || !channel.isTextBased() || !('bulkDelete' in channel)) {
        return;
      }

      const idsArray = Array.from(messageIds);
      if (idsArray.length === 1) {
        const singleId = idsArray[0];
        if (singleId !== undefined) {
          await channel.messages.delete(singleId).catch((err: unknown) => {
            logger.error(`[SpamProtection] failed to delete message ${singleId}: ${formatError(err)}`);
          });
        }
      } else if (idsArray.length <= 100) {
        await channel.bulkDelete(idsArray, true).catch((err: unknown) => {
          logger.error(`[SpamProtection] failed to bulk delete in ${channelId}: ${formatError(err)}`);
        });
      } else {
        for (let i = 0; i < idsArray.length; i += 100) {
          const chunk = idsArray.slice(i, i + 100);
          await channel.bulkDelete(chunk, true).catch((err: unknown) => {
            logger.error(
              `[SpamProtection] failed to bulk delete chunk in ${channelId}: ${formatError(err)}`,
            );
          });
        }
      }

      this.stats.messagesDeleted += idsArray.length;
      if ('guild' in channel && channel.guild !== null) {
        const channelName = 'name' in channel && typeof channel.name === 'string' ? channel.name : channelId;
        await logManager.log(channel.guild, 'MESSAGES_DELETED', {
          description: `Deleted ${String(idsArray.length)} spam message(s)`,
          fields: [
            { name: 'Channel', value: `#${channelName}`, inline: true },
            { name: 'Messages', value: `${String(idsArray.length)} deleted`, inline: true },
            { name: 'Total Deleted', value: String(this.stats.messagesDeleted), inline: true },
          ],
        });
      }
    } catch (err: unknown) {
      logger.error(`[SpamProtection] batch delete failed in ${channelId}: ${formatError(err)}`);
    } finally {
      this.pendingDeletes.delete(channelId);
      this.deleteTimers.delete(channelId);
    }
  }

  public resetUserStrikes(guildId: GuildId, userId: UserId): boolean {
    return resetUserStrikes(this.userActivity, this.punishmentLocks, guildId, userId);
  }

  public getUserStrikes(guildId: GuildId, userId: UserId): Record<string, unknown> {
    return getUserStrikes(this.userActivity, this.punishmentLocks, guildId, userId);
  }

  public clearCache(): void {
    clearCache(this.userActivity);
  }

  public getStats(): Record<string, unknown> {
    return {
      ...this.stats,
      maps: {
        activeGuilds: this.configs.keys().length,
        trackedUsers: this.userActivity.keys().length,
        activeLocks: this.punishmentLocks.keys().length,
        pendingDeletes: this.pendingDeletes.size,
      },
      ratios: {
        trustedBypassRate:
          this.stats.trustedUsersBypassed > 0
            ? `${((this.stats.trustedUsersBypassed / Math.max(1, this.stats.messagesProcessed)) * 100).toFixed(2)}%`
            : '0%',
        punishmentRate:
          this.stats.usersWarned > 0
            ? `${((this.stats.usersPunished / this.stats.usersWarned) * 100).toFixed(2)}%`
            : '0%',
      },
    };
  }

  public shutdown(): Promise<void> {
    for (const timer of this.deleteTimers.values()) {
      clearTimeout(timer);
    }
    this.deleteTimers.clear();
    this.configs.close();
    this.userActivity.close();
    this.punishmentLocks.close();
    this.recentNotifications.close();
    this.strikeCooldowns.close();
    return Promise.resolve();
  }
}

const instance = new SpamProtection();
export default instance;
export { SpamProtection };
