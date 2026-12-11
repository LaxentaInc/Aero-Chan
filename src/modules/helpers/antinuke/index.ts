import {
  Channel,
  Emoji,
  Guild,
  Role,
  Sticker,
  User,
  Webhook,
} from 'discord.js';
import type { Collection } from 'mongodb';
import NodeCache from 'node-cache';
import { ActionType, GuildId, UserId } from '../../../types/antiraid';
import { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import logManager from '../logManager';
import { registerStoredButtons } from './buttons';
import { AntiNukeSettings, getDefaultConfig } from './config';
import {
  AntiNukeConfigDoc,
  getConfigAsync as fetchConfigAsync,
  initMongoDB,
  syncConfigs as syncDbConfigs,
  updateConfig as updateDbConfig,
} from './database';
import { findExecutor, getThreshold, isTrusted } from './detection';
import { logToChannel, notifyOwner } from './notification';
import { executePunishment, stripDangerousRoles } from './punishment';
import {
  backupAllGuilds,
  backupGuild,
  batchRestoreChannels,
  DeletedChannelRecord,
  DeletedRoleRecord,
} from './restoration';
import type { GuildBackupSnapshot } from './storage';
import {
  getActionCount,
  trackAction,
  trackDeletion,
  trackRoleDeletion,
} from './tracking';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// antinuke orchestrator: tracks destructive events first, locks guild punishment, strips and punishes, then batch restores
class AntiNuke {
  public moduleName = 'AntiNuke';
  public client: ExtendedClient | null;
  public db: unknown = null;
  public collection: Collection<AntiNukeConfigDoc> | null = null;
  public configs: NodeCache;
  public recentActions: NodeCache;
  public deletedChannels: Map<GuildId, DeletedChannelRecord[]>;
  public deletedRoles: Map<GuildId, DeletedRoleRecord[]>;
  public guildUnderAttack: Set<GuildId>;
  public auditLogRequests: Map<GuildId, Promise<User | null>>;
  public executorCache: NodeCache;
  public backups: Map<GuildId, GuildBackupSnapshot>;
  public restoreTimers: Map<string, NodeJS.Timeout>;
  public notifiedAttacks: NodeCache;
  public stats: Record<string, number>;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private backupTimeout: NodeJS.Timeout | null = null;
  private backupInterval: NodeJS.Timeout | null = null;

  constructor(client: ExtendedClient | null = null) {
    this.client = client;
    this.configs = new NodeCache({ stdTTL: 1800, checkperiod: 300 });
    this.recentActions = new NodeCache({ stdTTL: 300, checkperiod: 60 });
    this.deletedChannels = new Map();
    this.deletedRoles = new Map();
    this.guildUnderAttack = new Set();
    this.auditLogRequests = new Map();
    this.executorCache = new NodeCache({ stdTTL: 60, checkperiod: 15 });
    this.backups = new Map();
    this.restoreTimers = new Map();
    this.notifiedAttacks = new NodeCache({ stdTTL: 300, checkperiod: 60 });
    this.stats = {
      bans: 0,
      punishments: 0,
      restorations: 0,
    };

    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.init();
    }
  }

  public async init(): Promise<void> {
    try {
      const { collection } = await initMongoDB();
      this.collection = collection;
      if (collection !== null) {
        await syncDbConfigs(collection, this.configs);
      }
      this.startCleanupTimer();
      this.startBackupTimer();
    } catch (error: unknown) {
      logger.error(`[AntiNuke] init failed cleanly: ${formatError(error)}`);
    }
  }

  // synchronous config getter backed by l1 cache with lazy background redis/mongo hydration
  public getConfig(guildId: GuildId): AntiNukeSettings {
    const cached = this.configs.get<Partial<AntiNukeSettings>>(guildId);
    const defaults = getDefaultConfig();

    if (cached === undefined) {
      this.configs.set(guildId, defaults);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(`[AntiNuke] background config hydration failed for ${guildId}: ${formatError(err)}`);
      });
      return defaults;
    }

    return { ...defaults, ...cached };
  }

  // async config getter hydrating l1 -> redis -> mongodb -> local json -> defaults
  public async getConfigAsync(guildId: GuildId): Promise<AntiNukeSettings> {
    return fetchConfigAsync(this.collection, this.configs, guildId);
  }

  public async updateConfig(
    guildId: GuildId,
    newConfig: Partial<AntiNukeSettings>,
  ): Promise<boolean> {
    return updateDbConfig(this.collection, this.configs, guildId, newConfig);
  }

  public async toggleModule(guildId: GuildId, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled });
  }

  public async disable(guildId: GuildId): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }

  public async syncConfigs(): Promise<void> {
    await syncDbConfigs(this.collection, this.configs);
  }

  public handleChannelDelete(channel: Channel & { guild?: Guild }): void {
    if (channel.guild === undefined) return;
    void this.processEvent(channel.guild, 'CHANNEL_DELETE', channel);
  }

  public handleChannelCreate(channel: Channel & { guild?: Guild }): void {
    if (channel.guild === undefined) return;
    void this.processEvent(channel.guild, 'CHANNEL_CREATE', channel);
    this.scheduleBackup(channel.guild);
  }

  public handleChannelUpdate(_oldCh: Channel, newCh: Channel & { guild?: Guild }): void {
    if (newCh.guild === undefined) return;
    this.scheduleBackup(newCh.guild);
  }

  public handleRoleDelete(role: Role): void {
    void this.processEvent(role.guild, 'ROLE_DELETE', role);
  }

  public handleEmojiDelete(emoji: Emoji & { guild?: Guild }): void {
    if (emoji.guild === undefined) return;
    void this.processEvent(emoji.guild, 'EMOJI_DELETE', emoji);
  }

  public handleStickerDelete(sticker: Sticker & { guild?: Guild | null }): void {
    if (sticker.guild === undefined || sticker.guild === null) return;
    void this.processEvent(sticker.guild, 'STICKER_DELETE', sticker);
  }

  public handleWebhookCreate(webhook: Webhook & { guild?: Guild }): void {
    if (webhook.guild === undefined) return;
    void this.processEvent(webhook.guild, 'WEBHOOK_CREATE', webhook);
  }

  public handleWebhookUpdate(webhookOrChannel: (Webhook | Channel) & { guild?: Guild }): void {
    const guild = webhookOrChannel.guild;
    if (guild === undefined) return;
    void this.processEvent(guild, 'WEBHOOK_UPDATE', webhookOrChannel);
  }

  public async processEvent(
    guild: Guild,
    eventType: ActionType,
    target: { id?: string | null; name?: string | null; user?: { id?: string | null } | null },
  ): Promise<void> {
    const config = this.getConfig(guild.id);
    if (!config.enabled) return;

    if (eventType === 'CHANNEL_DELETE') {
      trackDeletion(this.deletedChannels, guild.id, {
        id: target.id ?? undefined,
        name: target.name ?? undefined,
      });
    } else if (eventType === 'ROLE_DELETE') {
      trackRoleDeletion(this.deletedRoles, guild.id, {
        id: target.id ?? undefined,
        name: target.name ?? undefined,
      });
    }

    let executor = await findExecutor(
      guild,
      eventType,
      { id: target.id ?? undefined, user: target.user ? { id: target.user.id ?? undefined } : undefined },
      this,
    );
    const deletedCount =
      (this.deletedChannels.get(guild.id)?.length ?? 0) +
      (this.deletedRoles.get(guild.id)?.length ?? 0);

    if (executor === null && deletedCount > 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      executor = await findExecutor(
        guild,
        eventType,
        { id: target.id ?? undefined, user: target.user ? { id: target.user.id ?? undefined } : undefined },
        this,
      );
    }
    if (executor === null) return;

    await logManager.log(guild, eventType, {
      target: {
        id: target.id ?? undefined,
        name: target.name ?? undefined,
        user: target.user ? { id: target.user.id ?? undefined } : undefined,
      },
      executor,
      fields: [
        {
          name: 'Event Type',
          value: eventType.replace(/_/g, ' '),
          inline: true,
        },
        {
          name: 'Target',
          value: target.name ?? target.id ?? 'Unknown',
          inline: true,
        },
      ],
    });

    const isWhitelistedExecutor = executor.bot
      ? config.whitelistedBots.includes(executor.id)
      : config.whitelistedUsers.includes(executor.id);

    if (isWhitelistedExecutor) {
      trackAction(this.recentActions, guild.id, executor.id, eventType);
      const totalCount = getActionCount(this.recentActions, guild.id, executor.id);
      try {
        await notifyOwner(
          guild,
          executor,
          executor.bot ? 'bot' : 'user',
          config,
          totalCount,
          eventType,
          { whitelisted: true },
        );
        await logToChannel(
          guild,
          executor,
          executor.bot ? 'bot' : 'user',
          config,
          totalCount,
          eventType,
          { whitelisted: true },
        );
      } catch (e: unknown) {
        logger.error(`[AntiNuke] failed to send whitelisted notice: ${formatError(e)}`);
      }
      return;
    }

    if (isTrusted(executor, guild, config)) return;
    if (executor.id === this.client?.user?.id) return;

    trackAction(this.recentActions, guild.id, executor.id, eventType);

    if (this.guildUnderAttack.has(guild.id)) {
      return;
    }

    const count = getActionCount(this.recentActions, guild.id, executor.id);
    const threshold = getThreshold(eventType, config, executor.bot);

    if (count >= threshold) {
      this.guildUnderAttack.add(guild.id);
      const unlockTimer = setTimeout(() => {
        this.guildUnderAttack.delete(guild.id);
      }, 60_000);
      unlockTimer.unref();

      const punishType: 'bot' | 'user' = executor.bot ? 'bot' : 'user';

      const stripResult = await stripDangerousRoles(guild, executor);
      if (
        stripResult.success &&
        stripResult.strippedCount !== undefined &&
        stripResult.strippedCount > 0
      ) {
        this.stats.punishments += 1;
        await logManager.log(guild, 'ROLES_STRIPPED', {
          target: executor,
          fields: [
            {
              name: 'Roles Removed',
              value: `${String(stripResult.strippedCount)} dangerous roles`,
              inline: true,
            },
            {
              name: 'Reason',
              value: 'Exceeded destructive action threshold',
              inline: true,
            },
          ],
        });
      }

      // always punish offending human executors even when they had 0 strippable roles
      if (!executor.bot) {
        const punishResult = await executePunishment(guild, executor, punishType, config);
        if (punishResult.success) {
          this.stats.punishments += 1;
        }
        await logManager.log(guild, 'USER_PUNISHED', {
          target: executor,
          fields: [
            {
              name: 'Action',
              value: config.userAction,
              inline: true,
            },
            {
              name: 'Reason',
              value: `${String(count)} destructive actions in ${String(config.timeWindow ?? 30)}s`,
              inline: true,
            },
          ],
        });
      }

      const notifyKey = `${guild.id}-${executor.id}`;
      const lastNotify = this.notifiedAttacks.get<number>(notifyKey) ?? 0;
      if (Date.now() - lastNotify > 60_000) {
        this.notifiedAttacks.set(notifyKey, Date.now());
        const totalCount = getActionCount(this.recentActions, guild.id, executor.id);
        await notifyOwner(guild, executor, punishType, config, totalCount, eventType);
        await logToChannel(guild, executor, punishType, config, totalCount, eventType);
      }

      if (config.tryRestore) {
        this.scheduleRestore(guild, 4000);
      }
    }
  }

  public scheduleRestore(guild: Guild, delayMs = 4000): void {
    const restoreKey = guild.id;
    const existing = this.restoreTimers.get(restoreKey);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      void batchRestoreChannels(
        guild,
        this.deletedChannels,
        this.deletedRoles,
        this.backups,
      )
        .then((result) => {
          this.stats.restorations += result.restored;
        })
        .catch((err: unknown) => {
          logger.error(`[AntiNuke] batch restore failed in ${guild.id}: ${formatError(err)}`);
        })
        .finally(() => {
          this.restoreTimers.delete(restoreKey);
        });
    }, delayMs);
    timer.unref();
    this.restoreTimers.set(restoreKey, timer);
  }

  public scheduleBackup(guild: Guild): void {
    const key = `backup-${guild.id}`;
    if (this.restoreTimers.has(key)) return;

    const timer = setTimeout(() => {
      void backupGuild(guild, this.backups)
        .catch((err: unknown) => {
          logger.error(`[AntiNuke] scheduled backup failed for ${guild.id}: ${formatError(err)}`);
        })
        .finally(() => {
          this.restoreTimers.delete(key);
        });
    }, 10_000);
    timer.unref();
    this.restoreTimers.set(key, timer);
  }

  public async backupAllGuilds(): Promise<number> {
    return backupAllGuilds(this.client, this.backups, this.getConfig.bind(this));
  }

  public startCleanupTimer(): void {
    if (this.cleanupTimer !== null) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanupDeletionTracking();
    }, 60_000);
    this.cleanupTimer.unref();
  }

  public cleanupDeletionTracking(): void {
    const now = Date.now();
    const maxAge = 5 * 60 * 1000;

    for (const [guildId, deletions] of this.deletedChannels.entries()) {
      const recent = deletions.filter((d) => now - d.timestamp < maxAge);
      if (recent.length === 0) {
        this.deletedChannels.delete(guildId);
      } else {
        this.deletedChannels.set(guildId, recent);
      }
    }

    for (const [guildId, deletions] of this.deletedRoles.entries()) {
      const recent = deletions.filter((d) => now - d.timestamp < maxAge);
      if (recent.length === 0) {
        this.deletedRoles.delete(guildId);
      } else {
        this.deletedRoles.set(guildId, recent);
      }
    }
  }

  public startBackupTimer(): void {
    if (this.backupTimeout === null) {
      this.backupTimeout = setTimeout(() => {
        void this.backupAllGuilds();
      }, 5000);
      this.backupTimeout.unref();
    }
    if (this.backupInterval === null) {
      this.backupInterval = setInterval(() => {
        void this.backupAllGuilds();
      }, 3_600_000);
      this.backupInterval.unref();
    }
  }

  public getStatus(guildId: GuildId): Record<string, unknown> {
    const config = this.getConfig(guildId);
    const tracked = this.recentActions
      .keys()
      .filter((k) => k.startsWith(`${guildId}-`)).length;
    const backup = this.backups.get(guildId);
    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      config,
      trackedUsers: tracked,
      backupChannels: backup?.channels.length ?? 0,
      backupRoles: backup?.roles.length ?? 0,
      underAttack: this.guildUnderAttack.has(guildId),
      pendingChannelRestores: this.deletedChannels.get(guildId)?.length ?? 0,
      pendingRoleRestores: this.deletedRoles.get(guildId)?.length ?? 0,
      stats: this.stats,
    };
  }

  public resetUser(guildId: GuildId, userId: UserId): void {
    this.recentActions.del(`${guildId}-${userId}`);
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    registerStoredButtons().catch((err: unknown) => {
      logger.error(`[AntiNuke] failed to register button prefix router: ${formatError(err)}`);
    });
  }

  public shutdown(): Promise<void> {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.backupTimeout !== null) {
      clearTimeout(this.backupTimeout);
      this.backupTimeout = null;
    }
    if (this.backupInterval !== null) {
      clearInterval(this.backupInterval);
      this.backupInterval = null;
    }
    for (const timer of this.restoreTimers.values()) {
      clearTimeout(timer);
    }
    this.restoreTimers.clear();
    this.configs.close();
    this.recentActions.close();
    this.executorCache.close();
    this.notifiedAttacks.close();
    return Promise.resolve();
  }
}

export default AntiNuke;
