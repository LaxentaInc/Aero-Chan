import { Guild, GuildMember, PermissionFlagsBits, Role, User } from 'discord.js';
import { logger } from '../../../utils/logger';
import { APASettings, DANGEROUS_PERMISSIONS } from './config';
import {
  APAStrippedRole,
  clearUserStripAsync,
  loadUserStripAsync,
  saveUserStripAsync,
} from './storage';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface APAStripResult {
  success: boolean;
  reason?: string;
  hierarchyIssue?: boolean;
  count: number;
  strippedRoles?: APAStrippedRole[];
}

export interface APAPunishmentResult {
  success: boolean;
  action?: string;
  reason?: string;
}

export interface APARestoreUserRolesResult {
  success: boolean;
  restoredCount: number;
  errors: string[];
}

// removes dangerous roles from an untrusted executor and persists the snapshot to redis and json
async function stripDangerousRoles(
  guild: Guild,
  executor: User,
  prefetchedMember: GuildMember | null = null,
): Promise<APAStripResult> {
  try {
    const member = prefetchedMember ?? (await guild.members.fetch(executor.id).catch(() => null));
    if (member === null) {
      return { success: false, reason: 'User left server', count: 0 };
    }

    const botMember = guild.members.me;
    if (botMember === null) {
      return { success: false, reason: 'Cannot fetch bot', count: 0 };
    }

    if (!member.manageable) {
      return {
        success: false,
        reason: 'Role Hierarchy',
        hierarchyIssue: true,
        count: 0,
      };
    }

    const dangerousRoles = member.roles.cache.filter(
      (role: Role) =>
        role.id !== guild.id &&
        !role.managed &&
        botMember.roles.highest.position > role.position &&
        DANGEROUS_PERMISSIONS.some((perm) => role.permissions.has(perm)),
    );

    if (dangerousRoles.size === 0) {
      return { success: true, count: 0, strippedRoles: [] };
    }

    const strippedRoles: APAStrippedRole[] = dangerousRoles.map((role: Role) => ({
      id: role.id,
      name: role.name,
      permissions: role.permissions.bitfield.toString(),
    }));

    await member.roles.remove(dangerousRoles, 'APA: Removed dangerous roles from violator');

    await saveUserStripAsync(guild.id, executor.id, {
      strippedRoles,
      strippedCount: dangerousRoles.size,
    });

    return {
      success: true,
      count: dangerousRoles.size,
      strippedRoles,
    };
  } catch (err: unknown) {
    logger.error(`[APA] strip failed in ${guild.id}: ${formatError(err)}`);
    return {
      success: false,
      reason: formatError(err),
      count: 0,
    };
  }
}

// executes configured timeout, kick, or ban punishment against the executor
async function executePunishment(
  member: GuildMember | null,
  guild: Guild,
  config: Partial<APASettings>,
): Promise<APAPunishmentResult> {
  try {
    if (member === null) {
      return { success: false, reason: 'Member not found' };
    }

    const botMember = guild.members.me;
    const action = config.punishment ?? 'timeout';

    if (action === 'ban' && botMember?.permissions.has(PermissionFlagsBits.BanMembers) !== true) {
      return { success: false, reason: 'Missing BAN_MEMBERS permission' };
    }
    if (action === 'kick' && botMember?.permissions.has(PermissionFlagsBits.KickMembers) !== true) {
      return { success: false, reason: 'Missing KICK_MEMBERS permission' };
    }
    if (
      action === 'timeout' &&
      botMember?.permissions.has(PermissionFlagsBits.ModerateMembers) !== true
    ) {
      return { success: false, reason: 'Missing MODERATE_MEMBERS permission' };
    }

    if (!member.manageable) {
      return { success: false, reason: 'Role hierarchy issue' };
    }

    if (member.id === guild.ownerId) {
      return { success: false, reason: 'Cannot punish server owner' };
    }

    const reason = 'APA: Permission abuse violation';
    if (action === 'ban') {
      await member.ban({ reason, deleteMessageSeconds: 0 });
      return { success: true, action: 'Banned from server' };
    }
    if (action === 'kick') {
      await member.kick(reason);
      return { success: true, action: 'Kicked from server' };
    }
    if (action === 'timeout') {
      const minutes = config.timeoutMinutes ?? 30;
      await member.timeout(minutes * 60 * 1000, reason);
      return { success: true, action: `Timed out for ${String(minutes)} minutes` };
    }

    return { success: false, reason: `Unknown action: ${action}` };
  } catch (err: unknown) {
    logger.error(`[APA] punishment failed in ${guild.id}: ${formatError(err)}`);
    return { success: false, reason: formatError(err) };
  }
}

// restores previously stripped roles from redis or local json snapshot
async function restoreUserRoles(
  guild: Guild,
  userId: string,
): Promise<APARestoreUserRolesResult> {
  try {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (member === null) {
      return {
        success: false,
        restoredCount: 0,
        errors: ['User is no longer in the server'],
      };
    }

    const snapshot = await loadUserStripAsync(guild.id, userId);
    if (snapshot === null || !Array.isArray(snapshot.strippedRoles) || snapshot.strippedRoles.length === 0) {
      return {
        success: false,
        restoredCount: 0,
        errors: ['No stored strip data for this user'],
      };
    }

    let restoredCount = 0;
    const errors: string[] = [];
    const rolesToAdd: Role[] = [];

    for (const roleData of snapshot.strippedRoles) {
      const role = guild.roles.cache.get(roleData.id);
      if (role === undefined) {
        errors.push(`Role @${roleData.name} no longer exists`);
        continue;
      }
      rolesToAdd.push(role);
    }

    if (rolesToAdd.length > 0) {
      try {
        await member.roles.add(rolesToAdd, 'APA: Restoring stripped roles via owner button');
        restoredCount = rolesToAdd.length;
      } catch (err: unknown) {
        errors.push(`Failed to restore roles: ${formatError(err)}`);
      }
    }

    if (restoredCount > 0) {
      await clearUserStripAsync(guild.id, userId);
    }

    return {
      success: restoredCount > 0,
      restoredCount,
      errors,
    };
  } catch (err: unknown) {
    logger.error(`[APA] failed to restore user roles: ${formatError(err)}`);
    return {
      success: false,
      restoredCount: 0,
      errors: [formatError(err)],
    };
  }
}

function getActionsTakenMessage(results: {
  roleNeutralized?: boolean;
  stripResult?: APAStripResult;
  punishmentResult?: APAPunishmentResult;
}): string {
  const lines: string[] = [];
  if (results.roleNeutralized === true) {
    lines.push('- Role permissions stripped');
  }
  if (results.stripResult?.success === true && results.stripResult.count > 0) {
    lines.push(`- Removed ${String(results.stripResult.count)} dangerous role(s) from user`);
  }
  if (results.punishmentResult?.success === true) {
    lines.push(`- ${results.punishmentResult.action ?? 'Punished'}`);
  }
  if (results.punishmentResult !== undefined && !results.punishmentResult.success) {
    lines.push(`- Punishment failed: ${results.punishmentResult.reason ?? 'Unknown reason'}`);
  }
  return lines.length > 0 ? lines.join('\n') : '- No actions taken';
}

export { stripDangerousRoles, executePunishment, restoreUserRoles, getActionsTakenMessage };
export default {
  stripDangerousRoles,
  executePunishment,
  restoreUserRoles,
  getActionsTakenMessage,
};
