import { AuditLogEvent, Guild, GuildMember, User } from 'discord.js';
import type NodeCache from 'node-cache';
import { logger } from '../../../utils/logger';
import logManager from '../logManager';
import type { AMASettings } from './config';
import { notifyAndLog } from './notification';
import { executePunishment } from './punishment';

export interface AMATrackedAction {
  type: string;
  targetId: string;
  targetUsername: string;
  timestamp: number;
}

export interface AMAViolationData {
  kickCount: number;
  banCount: number;
  kickThresholdExceeded: boolean;
  banThresholdExceeded: boolean;
  recentActions: AMATrackedAction[];
  targetUser: {
    id: string;
    username: string;
  };
  isBot: boolean;
}

export interface AMAContext {
  getConfig?: (guildId: string) => AMASettings;
  getGuildById?: (guildId: string) => Promise<Guild | null>;
  trackAction?: (
    guildId: string,
    executorId: string,
    actionType: string,
    targetUser: User,
    config: AMASettings,
    executor?: User,
  ) => Promise<void>;
  handleMassActionViolation?: (
    guildId: string,
    executorId: string,
    violationData: AMAViolationData,
    config: AMASettings,
  ) => Promise<void>;
  stripDangerousRoles?: (
    member: GuildMember,
    guild: Guild,
  ) => Promise<{ success: boolean; removedCount?: number }>;
  actionTracking?: NodeCache;
  processingViolations?: Set<string>;
  moduleName: string;
  executor?: User;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTrustedUser(
  user: { id: string },
  guild: Guild,
  config: Partial<AMASettings>,
): boolean {
  if (user.id === guild.ownerId) return true;
  if (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(user.id)) return true;

  const member = guild.members.cache.get(user.id);
  if (member !== undefined && Array.isArray(config.trustedRoles)) {
    return config.trustedRoles.some((roleId) => member.roles.cache.has(roleId));
  }
  return false;
}

async function handleModeratorAction(
  guild: Guild,
  actionType: string,
  targetUser: User,
  context: AMAContext,
): Promise<void> {
  if (context.getConfig === undefined || context.trackAction === undefined) return;
  const config = context.getConfig(guild.id);
  if (!config.enabled) return;

  try {
    const auditLogType =
      actionType === 'MEMBER_KICK' ? AuditLogEvent.MemberKick : AuditLogEvent.MemberBanAdd;

    const auditLogs = await guild.fetchAuditLogs({
      type: auditLogType,
      limit: 10,
    });

    const relevantEntry = auditLogs.entries.find((entry) => {
      const targetObj = entry.target as { id?: string } | null;
      return targetObj?.id === targetUser.id && Date.now() - entry.createdTimestamp < 15_000;
    });

    if (relevantEntry === undefined) return;
    const executor = relevantEntry.executor;
    if (!(executor instanceof User)) return;
    if (executor.system) return;

    if (config.bypassTrusted && isTrustedUser(executor, guild, config)) {
      return;
    }

    await context.trackAction(guild.id, executor.id, actionType, targetUser, config, executor);
  } catch (error: unknown) {
    logger.error(
      `[${context.moduleName}] error handling ${actionType} in ${guild.id}: ${formatError(error)}`,
    );
  }
}

async function trackAction(
  guildId: string,
  executorId: string,
  actionType: string,
  targetUser: User,
  config: AMASettings,
  context: AMAContext,
): Promise<void> {
  const { actionTracking, processingViolations, handleMassActionViolation, executor } =
    context;
  if (actionTracking === undefined || handleMassActionViolation === undefined) return;

  const isBot = executor?.bot === true;
  const uniqueKey = `${guildId}-${executorId}`;

  if (processingViolations?.has(uniqueKey) === true) {
    return;
  }

  const userActions = actionTracking.get<AMATrackedAction[]>(uniqueKey) ?? [];
  const now = Date.now();
  const targetId = targetUser.id;
  const targetUsername = targetUser.username;

  userActions.push({
    type: actionType,
    targetId,
    targetUsername,
    timestamp: now,
  });

  const timeWindowMs = config.timeWindow * 1000;
  const recentActions = userActions.filter((action) => now - action.timestamp < timeWindowMs);
  actionTracking.set(uniqueKey, recentActions);

  const kickCount = recentActions.filter((a) => a.type === 'MEMBER_KICK').length;
  const banCount = recentActions.filter((a) => a.type === 'MEMBER_BAN_ADD').length;

  const guild =
    context.getGuildById !== undefined ? await context.getGuildById(guildId) : null;

  if (guild !== null) {
    const eventTypeLog = actionType === 'MEMBER_KICK' ? 'KICK_TRACKED' : 'BAN_TRACKED';
    await logManager.log(guild, eventTypeLog, {
      executor,
      description: `${actionType === 'MEMBER_KICK' ? 'Kick' : 'Ban'} tracked: ${executor?.username ?? executorId} -> ${targetUsername}`,
      fields: [
        { name: 'Target', value: `${targetUsername} (${targetId})`, inline: true },
        { name: 'Count', value: `${String(kickCount)} kicks, ${String(banCount)} bans`, inline: true },
      ],
    });
  }

  const kickThreshold = isBot ? config.botKickThreshold || 2 : config.kickThreshold;
  const banThreshold = isBot ? config.botBanThreshold || 2 : config.banThreshold;

  const kickThresholdExceeded = kickCount >= kickThreshold;
  const banThresholdExceeded = banCount >= banThreshold;

  if (kickThresholdExceeded || banThresholdExceeded) {
    if (guild !== null) {
      await logManager.log(guild, 'MASS_ACTION_DETECTED', {
        executor,
        description: `Mass action threshold exceeded (${isBot ? 'BOT' : 'USER'})`,
        fields: [
          { name: 'Kicks', value: `${String(kickCount)}/${String(kickThreshold)}`, inline: true },
          { name: 'Bans', value: `${String(banCount)}/${String(banThreshold)}`, inline: true },
          { name: 'Window', value: `${String(config.timeWindow)}s`, inline: true },
        ],
      });
    }

    await handleMassActionViolation(
      guildId,
      executorId,
      {
        kickCount,
        banCount,
        kickThresholdExceeded,
        banThresholdExceeded,
        recentActions,
        targetUser: {
          id: targetId,
          username: targetUsername,
        },
        isBot,
      },
      config,
    );
  }
}

async function handleMassActionViolation(
  guildId: string,
  executorId: string,
  violationData: AMAViolationData,
  config: AMASettings,
  context: AMAContext,
): Promise<void> {
  const { getGuildById, actionTracking, processingViolations, moduleName, stripDangerousRoles } =
    context;
  if (
    getGuildById === undefined ||
    actionTracking === undefined ||
    processingViolations === undefined
  ) {
    return;
  }

  const uniqueKey = `${guildId}-${executorId}`;
  if (processingViolations.has(uniqueKey)) return;

  processingViolations.add(uniqueKey);
  const unlockTimer = setTimeout(() => {
    processingViolations.delete(uniqueKey);
  }, 60_000);
  unlockTimer.unref();

  const guild = await getGuildById(guildId);
  if (guild === null) return;

  const executor = await guild.members.fetch(executorId).catch(() => null);
  if (executor === null) return;

  try {
    // clear tracked actions using canonical `${guildId}-${executorId}` key
    actionTracking.del(uniqueKey);

    const actionsPerformed: string[] = [];

    if (stripDangerousRoles !== undefined) {
      const stripResult = await stripDangerousRoles(executor, guild);
      if (stripResult.success && (stripResult.removedCount ?? 0) > 0) {
        actionsPerformed.push(
          `Emergency Strip: Removed ${String(stripResult.removedCount ?? 0)} admin roles`,
        );
      }
    }

    for (const action of config.punishmentActions) {
      const result = await executePunishment(executor, guild, action, config);
      if (result.success) {
        actionsPerformed.push(result.action);
      }
    }

    await notifyAndLog(guild, executor, violationData, actionsPerformed, config);
  } catch (error: unknown) {
    logger.error(
      `[${moduleName}] error handling mass action violation in ${guildId}: ${formatError(error)}`,
    );
  }
}

export { isTrustedUser, handleModeratorAction, trackAction, handleMassActionViolation };
export default {
  isTrustedUser,
  handleModeratorAction,
  trackAction,
  handleMassActionViolation,
};
