import { Guild, GuildBan, GuildMember, User } from 'discord.js';
import type { Collection } from 'mongodb';
import NodeCache from 'node-cache';
import { GuildId, UserId } from '../../../types/antiraid';
import { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { init as initButtons } from './buttons';
import { AMASettings, getDefaultConfig } from './config';
import {
  AMAConfigDoc,
  createDefaultConfig as createDbDefaultConfig,
  getConfigAsync as fetchConfigAsync,
  initMongoDB,
  syncConfigs as syncDbConfigs,
  updateConfig as updateDbConfig,
} from './database';
import {
  AMATrackedAction,
  AMAViolationData,
  handleMassActionViolation,
  handleModeratorAction,
  isTrustedUser,
  trackAction,
} from './detection';
import { notifyAndLog } from './notification';
import { executePunishment, stripDangerousRoles } from './punishment';
import { cleanupOldActions as runCleanup } from './tracking';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// anti-mass-action (ama) orchestrator: detects mass kicks and bans by moderators or compromised bots
class MassActionProtectionModule {
  public moduleName = 'mass-action-protection';
  public configs: NodeCache;
  public actionTracking: NodeCache;
  public processingViolations: Set<string>;
  public collection: Collection<AMAConfigDoc> | null = null;
  public client: ExtendedClient | null;

  constructor(discordClient: ExtendedClient | null = null) {
    this.configs = new NodeCache({ stdTTL: 1800, checkperiod: 300 });
    this.actionTracking = new NodeCache({ stdTTL: 300, checkperiod: 60 });
    this.processingViolations = new Set();
    this.client = discordClient;

    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initMongoDB();
    }
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    try {
      initButtons();
    } catch (err: unknown) {
      logger.error(`[${this.moduleName}] failed to initialize buttons: ${formatError(err)}`);
    }
  }

  public async initMongoDB(): Promise<void> {
    try {
      const { collection } = await initMongoDB();
      this.collection = collection;
      await this.syncConfigs();
    } catch (err: unknown) {
      logger.error(`[${this.moduleName}] initMongoDB failed cleanly: ${formatError(err)}`);
    }
  }

  public async syncConfigs(): Promise<void> {
    await syncDbConfigs(this.collection, this.configs);
  }

  public getConfig(guildId: GuildId): AMASettings {
    const cached = this.configs.get<Partial<AMASettings>>(guildId);
    const defaults = getDefaultConfig();

    if (cached === undefined) {
      this.configs.set(guildId, defaults);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] background config hydration failed for ${guildId}: ${formatError(err)}`,
        );
      });
      return defaults;
    }

    return { ...defaults, ...cached };
  }

  public async getConfigAsync(guildId: GuildId): Promise<AMASettings> {
    return fetchConfigAsync(this.collection, this.configs, guildId);
  }

  public async handleMemberRemove(member: GuildMember): Promise<void> {
    await this.handleModeratorAction(member.guild, 'MEMBER_KICK', member.user);
  }

  public async handleBanAdd(ban: GuildBan): Promise<void> {
    await this.handleModeratorAction(ban.guild, 'MEMBER_BAN_ADD', ban.user);
  }

  public async handleModeratorAction(
    guild: Guild,
    actionType: string,
    targetUser: User,
  ): Promise<void> {
    await handleModeratorAction(guild, actionType, targetUser, {
      getConfig: (gid: GuildId) => this.getConfig(gid),
      trackAction: (
        gid: GuildId,
        eid: UserId,
        at: string,
        tu: User,
        cfg: AMASettings,
        executor?: User,
      ) => this.trackAction(gid, eid, at, tu, cfg, executor),
      moduleName: this.moduleName,
    });
  }

  // passes getGuildById into trackAction context so KICK_TRACKED, BAN_TRACKED, and MASS_ACTION_DETECTED log to logManager
  public async trackAction(
    guildId: GuildId,
    executorId: UserId,
    actionType: string,
    targetUser: User,
    config: AMASettings,
    executor?: User,
  ): Promise<void> {
    await trackAction(guildId, executorId, actionType, targetUser, config, {
      actionTracking: this.actionTracking,
      processingViolations: this.processingViolations,
      getGuildById: (gid: GuildId) => this.getGuildById(gid),
      handleMassActionViolation: (
        gid: GuildId,
        eid: UserId,
        vd: AMAViolationData,
        cfg: AMASettings,
      ) => this.handleMassActionViolation(gid, eid, vd, cfg),
      moduleName: this.moduleName,
      executor,
    });
  }

  public async handleMassActionViolation(
    guildId: GuildId,
    executorId: UserId,
    violationData: AMAViolationData,
    config: AMASettings,
  ): Promise<void> {
    await handleMassActionViolation(guildId, executorId, violationData, config, {
      getGuildById: (gid: GuildId) => this.getGuildById(gid),
      actionTracking: this.actionTracking,
      processingViolations: this.processingViolations,
      moduleName: this.moduleName,
      stripDangerousRoles: (m: GuildMember, g: Guild) => stripDangerousRoles(m, g),
    });
  }

  public async executePunishment(
    member: GuildMember,
    guild: Guild,
    action: string,
    config: AMASettings,
  ): Promise<{ success: boolean; action: string }> {
    return executePunishment(member, guild, action, config);
  }

  public async notifyAndLog(
    guild: Guild,
    violator: GuildMember,
    violationData: AMAViolationData,
    actionsPerformed: string[],
    config: AMASettings,
  ): Promise<void> {
    await notifyAndLog(guild, violator, violationData, actionsPerformed, config);
  }

  public isTrustedUser(user: User, guild: Guild, config: Partial<AMASettings>): boolean {
    return isTrustedUser(user, guild, config);
  }

  public cleanupOldActions(): void {
    runCleanup(this.actionTracking, (gid) => this.getConfig(gid));
  }

  public async getGuildById(guildId: GuildId): Promise<Guild | null> {
    if (this.client === null) {
      return null;
    }
    try {
      return (
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId))
      );
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] failed to fetch guild ${guildId}: ${formatError(error)}`);
      return null;
    }
  }

  public async createDefaultConfig(guildId: GuildId): Promise<AMASettings | null> {
    return createDbDefaultConfig(this.collection, this.configs, guildId, getDefaultConfig());
  }

  public async updateConfig(
    guildId: GuildId,
    newConfig: Partial<AMASettings>,
  ): Promise<boolean> {
    return updateDbConfig(this.collection, this.configs, guildId, newConfig);
  }

  public getTrackingStats(guildId: GuildId): Record<string, unknown> {
    const prefix = `${guildId}-`;
    const keys = this.actionTracking.keys().filter((k) => k.startsWith(prefix));

    if (keys.length === 0) {
      return { activeUsers: 0, totalActions: 0 };
    }

    let totalActions = 0;
    const userBreakdown = keys.map((key) => {
      const actions = this.actionTracking.get<AMATrackedAction[]>(key) ?? [];
      const userId = key.replace(prefix, '');
      totalActions += actions.length;
      return {
        userId,
        actionCount: actions.length,
        kicks: actions.filter((a) => a.type === 'MEMBER_KICK').length,
        bans: actions.filter((a) => a.type === 'MEMBER_BAN_ADD').length,
      };
    });

    return {
      activeUsers: keys.length,
      totalActions,
      userBreakdown,
    };
  }

  public getStatus(guildId: GuildId): Record<string, unknown> {
    const config = this.getConfig(guildId);
    const trackingStats = this.getTrackingStats(guildId);
    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      config,
      trackingStats,
      isConnectedToMongoDB: this.collection !== null,
      hasDiscordClient: this.client !== null,
      lastSync: new Date().toISOString(),
    };
  }

  public async toggleModule(guildId: GuildId, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled });
  }

  public async disable(guildId: GuildId): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }

  // clears tracked action history using `${guildId}-${userId}` keys matching detection.ts
  public resetUserTracking(guildId: GuildId, userId: UserId): boolean {
    const key = `${guildId}-${userId}`;
    if (this.actionTracking.has(key)) {
      this.actionTracking.del(key);
      return true;
    }
    return false;
  }

  // retrieves tracked action history using `${guildId}-${userId}` keys matching detection.ts
  public getActionHistory(
    guildId: GuildId,
    userId: UserId | null = null,
  ): (AMATrackedAction & { executorId?: string })[] {
    if (userId !== null) {
      return this.actionTracking.get<AMATrackedAction[]>(`${guildId}-${userId}`) ?? [];
    }
    const prefix = `${guildId}-`;
    const keys = this.actionTracking.keys().filter((k) => k.startsWith(prefix));
    const allActions: (AMATrackedAction & { executorId: string })[] = [];
    for (const key of keys) {
      const executorId = key.slice(prefix.length);
      const userActions = this.actionTracking.get<AMATrackedAction[]>(key) ?? [];
      for (const action of userActions) {
        allActions.push({
          ...action,
          executorId,
        });
      }
    }
    return allActions.sort((a, b) => b.timestamp - a.timestamp);
  }

  public shutdown(): Promise<void> {
    this.configs.close();
    this.actionTracking.close();
    this.processingViolations.clear();
    return Promise.resolve();
  }
}

const instance = new MassActionProtectionModule();
export default instance;
export { instance, MassActionProtectionModule };
