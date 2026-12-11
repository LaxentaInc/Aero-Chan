import { Guild, GuildMember, Role } from 'discord.js';
import NodeCache from 'node-cache';
import { ActionType, GuildId } from '../../../types/antiraid';
import { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import logManager from '../logManager';
import { registerStoredButtons } from './buttons';
import {
  APASettings,
  DANGEROUS_PERMISSIONS,
  getDefaultConfig,
  getPermissionName,
} from './config';
import db from './database';
import {
  canPunish,
  findExecutor,
  getAddedDangerousPermissions,
  getDangerousPermissions,
  hasDangerousPermissions,
  isSelfAssignment,
  isTrusted,
  validateBotPermissions,
} from './detection';
import {
  notifyAndLog,
  notifyIgnoredAction,
  notifyPermissionFailure,
} from './notification';
import { neutralizeRole } from './neutralize';
import {
  APAPunishmentResult,
  APAStripResult,
  executePunishment,
  stripDangerousRoles,
} from './punishment';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// anti-permission abuse (apa) orchestrator: neutralizes newly granted dangerous role perms and punishes untrusted actors
class AntiPermissionAbuse {
  public moduleName = 'APA';
  public client: ExtendedClient | null;
  public configs: NodeCache;
  public punishedUsers: NodeCache;
  public metrics: Record<string, number>;

  constructor(client: ExtendedClient | null = null) {
    this.moduleName = 'APA';
    this.client = client;
    this.configs = new NodeCache({ stdTTL: 1800, checkperiod: 300 });
    this.punishedUsers = new NodeCache({ stdTTL: 60, checkperiod: 15 });
    this.metrics = {
      eventsProcessed: 0,
      rolesNeutralized: 0,
      punishmentsExecuted: 0,
      duplicatesPrevented: 0,
      permissionFailures: 0,
    };

    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.init();
    }
  }

  public async init(): Promise<void> {
    try {
      await db.connect();
      await this.syncConfigs();
    } catch (err: unknown) {
      logger.error(`[${this.moduleName}] init failed cleanly: ${formatError(err)}`);
    }
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    registerStoredButtons().catch((err: unknown) => {
      logger.error(`[${this.moduleName}] failed registering stored buttons: ${formatError(err)}`);
    });
  }

  public async syncConfigs(): Promise<void> {
    try {
      const defaults = getDefaultConfig();
      const dbConfigs = await db.getAllConfigs();
      for (const dbConfig of dbConfigs) {
        const guildId = dbConfig.guildId;
        const merged: APASettings = { ...defaults, ...dbConfig.config };
        const cachedConfig = this.configs.get<APASettings>(guildId);
        if (cachedConfig === undefined || JSON.stringify(cachedConfig) !== JSON.stringify(merged)) {
          this.configs.set(guildId, merged);
        }
      }
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] config sync loop failed: ${formatError(error)}`);
    }
  }

  public getConfig(guildId: GuildId): APASettings {
    const cached = this.configs.get<Partial<APASettings>>(guildId);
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

  public async getConfigAsync(guildId: GuildId): Promise<APASettings> {
    return db.getConfigAsync(guildId, this.configs);
  }

  // merges partial updates with current config before writing through to l1, redis, and mongodb
  public async updateConfig(
    guildId: GuildId,
    newConfig: Partial<APASettings>,
  ): Promise<boolean> {
    const current = this.getConfig(guildId);
    const merged: APASettings = {
      ...getDefaultConfig(),
      ...current,
      ...newConfig,
    };
    this.configs.set(guildId, merged);
    return db.updateConfig(guildId, merged);
  }

  public async toggleModule(guildId: GuildId, enabled: boolean): Promise<boolean> {
    return this.updateConfig(guildId, { enabled });
  }

  public async disable(guildId: GuildId): Promise<boolean> {
    return this.toggleModule(guildId, false);
  }

  public async handleRoleCreate(role: Role): Promise<void> {
    await this.processEvent(role.guild, 'ROLE_CREATE', role, null, role);
  }

  public async handleRoleUpdate(oldRole: Role, newRole: Role): Promise<void> {
    await this.processEvent(newRole.guild, 'ROLE_UPDATE', newRole, oldRole, newRole);
  }

  public async handleMemberRoleAdd(member: GuildMember, role: Role): Promise<void> {
    await this.processEvent(member.guild, 'ROLE_ASSIGN', role, null, { member, role });
  }

  public async processEvent(
    guild: Guild,
    actionType: ActionType,
    role: Role,
    oldRole: Role | null,
    eventData: { member?: GuildMember; role?: Role } | Role,
  ): Promise<void> {
    const guildId = guild.id;
    const config = this.getConfig(guildId);

    if (!config.enabled) return;
    if (actionType === 'ROLE_CREATE' && !config.monitorRoleCreation) return;
    if (actionType === 'ROLE_UPDATE' && !config.monitorRoleUpdates) return;
    if (actionType === 'ROLE_ASSIGN' && !config.monitorRoleAssignments) return;
    if (role.managed) return;

    this.metrics.eventsProcessed += 1;

    try {
      let isDangerous = false;
      let dangerousPerms: bigint[] = [];

      if (actionType === 'ROLE_CREATE') {
        isDangerous = hasDangerousPermissions(role);
        if (isDangerous) dangerousPerms = getDangerousPermissions(role);
      } else if (actionType === 'ROLE_UPDATE' && oldRole !== null) {
        dangerousPerms = getAddedDangerousPermissions(oldRole, role);
        isDangerous = dangerousPerms.length > 0;
      } else if (actionType === 'ROLE_ASSIGN') {
        isDangerous = hasDangerousPermissions(role);
        if (isDangerous) dangerousPerms = getDangerousPermissions(role);
      }

      if (!isDangerous) return;

      const executor = await findExecutor(guild, actionType, role, eventData, config.auditLogTimeout);
      if (executor === null) return;

      const assignedMember = 'member' in eventData ? eventData.member : undefined;
      const targetInfo =
        actionType === 'ROLE_ASSIGN' && assignedMember !== undefined
          ? `Assigned to: ${assignedMember.user.username} (${assignedMember.id})`
          : '';

      const eventTypeMap: Record<string, string> = {
        ROLE_CREATE: 'DANGEROUS_ROLE_CREATE',
        ROLE_UPDATE: 'DANGEROUS_ROLE_UPDATE',
        ROLE_ASSIGN: 'DANGEROUS_ROLE_UPDATE',
      };

      const logFields = [
        { name: 'Role', value: `${role.name} (${role.id})`, inline: true },
        {
          name: 'Dangerous Permissions',
          value: dangerousPerms.map((p) => getPermissionName(p)).join(', ') || 'N/A',
          inline: false,
        },
      ];
      if (targetInfo.length > 0) {
        logFields.push({ name: 'Assigned To', value: targetInfo, inline: true });
      }

      await logManager.log(guild, eventTypeMap[actionType] ?? actionType, {
        target: role,
        executor,
        fields: logFields,
      });

      if (executor.id === this.client?.user?.id) return;

      const member = await guild.members.fetch(executor.id).catch(() => null);
      if (member === null) return;

      if (isTrusted(executor, guild, config)) {
        const reasonText =
          config.whitelistedUsers.includes(executor.id)
            ? 'User is whitelisted'
            : 'User is Owner or Trusted';
        await notifyIgnoredAction(guild, executor, actionType, role, dangerousPerms, reasonText, config);
        return;
      }

      const punishCheck = canPunish(guild, member);
      if (!punishCheck.success) {
        await notifyIgnoredAction(
          guild,
          executor,
          actionType,
          role,
          dangerousPerms,
          `Hierarchy: ${punishCheck.reason ?? 'Unavailable'}`,
          config,
        );
        return;
      }

      if (actionType === 'ROLE_ASSIGN' && isSelfAssignment(executor, eventData)) {
        return;
      }

      const permCheck = validateBotPermissions(guild);
      if (!permCheck.hasEssentialPerms) {
        this.metrics.permissionFailures += 1;
        if (config.notifyOwner && config.notifyOnPermissionFailure) {
          await notifyPermissionFailure(
            guild,
            executor,
            actionType,
            role,
            dangerousPerms,
            permCheck,
            config,
          );
        }
        return;
      }

      let roleNeutralized = false;
      if (actionType === 'ROLE_CREATE' || actionType === 'ROLE_UPDATE') {
        const neutralizeResult = await neutralizeRole(role, dangerousPerms);
        roleNeutralized = neutralizeResult.success;
        if (roleNeutralized) {
          this.metrics.rolesNeutralized += 1;
        } else {
          this.metrics.permissionFailures += 1;
          if (config.notifyOwner && config.notifyOnPermissionFailure) {
            await notifyPermissionFailure(
              guild,
              executor,
              actionType,
              role,
              dangerousPerms,
              permCheck,
              config,
            );
          }
        }
      }

      if (this.isAlreadyPunished(guildId, executor.id)) {
        this.metrics.duplicatesPrevented += 1;
        return;
      }

      let stripResult: APAStripResult = { success: false, count: 0 };
      if (config.stripExecutorRoles) {
        stripResult = await stripDangerousRoles(guild, executor);
        if (stripResult.success && stripResult.count > 0) {
          this.metrics.punishmentsExecuted += 1;
        }
      }

      const punishmentResult: APAPunishmentResult = await executePunishment(member, guild, config);
      if (punishmentResult.success) {
        this.metrics.punishmentsExecuted += 1;
      }

      this.markAsPunished(guildId, executor.id);

      await notifyAndLog(
        guild,
        executor,
        actionType,
        role,
        dangerousPerms,
        { roleNeutralized, stripResult, punishmentResult },
        config,
      );
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] error processing ${actionType}: ${formatError(error)}`);
    }
  }

  public isAlreadyPunished(guildId: string, userId: string): boolean {
    return this.punishedUsers.has(`${guildId}-${userId}`);
  }

  public markAsPunished(guildId: string, userId: string): void {
    const config = this.getConfig(guildId);
    const cooldownSec = config.punishmentCooldown || 300;
    this.punishedUsers.set(`${guildId}-${userId}`, Date.now(), cooldownSec);
  }

  public getStatus(guildId: string): Record<string, unknown> {
    const config = this.getConfig(guildId);
    const punishedCount = this.punishedUsers
      .keys()
      .filter((k) => k.startsWith(`${guildId}-`)).length;

    return {
      moduleName: this.moduleName,
      enabled: config.enabled,
      config,
      stats: {
        currentlyPunishedUsers: punishedCount,
        punishmentCooldownSeconds: config.punishmentCooldown,
      },
      metrics: this.metrics,
      dangerousPermissions: DANGEROUS_PERMISSIONS.map((p) => getPermissionName(p)),
      isConnectedToMongoDB: db.isConnected(),
      hasDiscordClient: this.client !== null,
    };
  }

  public async shutdown(): Promise<void> {
    this.configs.close();
    this.punishedUsers.close();
    await db.close();
  }
}

export default AntiPermissionAbuse;
