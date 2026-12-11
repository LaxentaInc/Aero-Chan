import { Guild, GuildMember, PermissionFlagsBits, Role, User } from 'discord.js';
import { logger } from '../../../utils/logger';
import { AntiNukeSettings } from './config';
import {
  loadUserStripAsync,
  saveUserStripAsync,
  StrippedRoleEntry,
} from './storage';

const DANGEROUS_PERMISSIONS = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'BanMembers',
  'KickMembers',
] as const;

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface StripRolesResult {
  success: boolean;
  reason?: string;
  hierarchyIssue?: boolean;
  strippedCount?: number;
  failedManagedRoles?: number;
  strippedRoles?: StrippedRoleEntry[];
  kickedBot?: boolean;
}

export interface PunishmentResult {
  success: boolean;
  action?: string;
  reason?: string;
}

export interface RestorePermissionsResult {
  success: boolean;
  restoredCount: number;
  errors: string[];
}

// strips dangerous managed and non-managed roles immediately and persists snapshot to redis and json
async function stripDangerousRoles(
  guild: Guild,
  executor: User,
  prefetchedMember: GuildMember | null = null,
): Promise<StripRolesResult> {
  try {
    const member = prefetchedMember ?? (await guild.members.fetch(executor.id).catch(() => null));
    if (member === null) {
      return { success: false, reason: 'User left server', strippedCount: 0 };
    }

    const botMember = guild.members.me;
    if (botMember === null) {
      return { success: false, reason: 'Cannot fetch bot', strippedCount: 0 };
    }

    if (!member.manageable) {
      logger.warn(
        `[AntiNuke] cannot strip ${executor.username}: target role >= bot highest role`,
      );
      return {
        success: false,
        reason: 'Role Hierarchy',
        hierarchyIssue: true,
        strippedCount: 0,
      };
    }

    const allRoles = member.roles.cache.filter((role: Role) => role.id !== guild.id);
    const managedRoles = allRoles.filter((role: Role) => role.managed);
    const nonManagedRoles = allRoles.filter((role: Role) => !role.managed);

    const strippedRoles: StrippedRoleEntry[] = [];
    let strippedCount = 0;
    let failedManagedRoles = 0;

    const permissionsToRemove = DANGEROUS_PERMISSIONS.map(
      (perm) => PermissionFlagsBits[perm],
    );

    for (const role of managedRoles.values()) {
      try {
        const currentPermissions = role.permissions;
        const newPermissions = currentPermissions.remove(permissionsToRemove);
        if (!currentPermissions.equals(newPermissions)) {
          await role.edit({
            permissions: newPermissions,
            reason: `AntiNuke: Stripping dangerous permissions from managed role for ${executor.username}`,
          });
          strippedRoles.push({
            id: role.id,
            name: role.name,
            managed: true,
            permissions: currentPermissions.bitfield.toString(),
            type: 'managed',
          });
          strippedCount += 1;
        }
      } catch (err: unknown) {
        logger.error(
          `[AntiNuke] failed to strip managed role "${role.name}" for ${executor.username}: ${formatError(err)}`,
        );
        failedManagedRoles += 1;
      }
    }

    if (nonManagedRoles.size > 0) {
      try {
        nonManagedRoles.forEach((role: Role) => {
          strippedRoles.push({
            id: role.id,
            name: role.name,
            managed: false,
            permissions: role.permissions.bitfield.toString(),
            type: 'role',
          });
        });
        await member.roles.remove(nonManagedRoles, 'AntiNuke Emergency Strip');
        strippedCount += nonManagedRoles.size;
      } catch (err: unknown) {
        logger.error(
          `[AntiNuke] failed to strip non-managed roles from ${executor.username}: ${formatError(err)}`,
        );
      }
    }

    if (
      failedManagedRoles > 0 &&
      failedManagedRoles === managedRoles.size &&
      executor.bot &&
      member.kickable
    ) {
      try {
        await member.kick('AntiNuke: Compromised bot - failed to strip all managed role permissions');
        return {
          success: true,
          strippedCount,
          kickedBot: true,
        };
      } catch (kickErr: unknown) {
        logger.error(
          `[AntiNuke] failed to kick bot ${executor.username}: ${formatError(kickErr)}`,
        );
      }
    }

    if (strippedRoles.length > 0) {
      await saveUserStripAsync(guild.id, executor.id, {
        strippedRoles,
        strippedCount,
        failedManagedRoles,
      });
    }

    return {
      success: strippedCount > 0,
      strippedCount,
      failedManagedRoles,
      strippedRoles,
    };
  } catch (err: unknown) {
    logger.error(`[AntiNuke] strip failed: ${formatError(err)}`);
    return {
      success: false,
      reason: formatError(err),
      strippedCount: 0,
    };
  }
}

// executes configured timeout, kick, or ban punishment on the offending user
async function executePunishment(
  guild: Guild,
  executor: User,
  punishType: 'bot' | 'user',
  config: Partial<AntiNukeSettings>,
  prefetchedMember: GuildMember | null = null,
): Promise<PunishmentResult> {
  try {
    if (punishType === 'bot') {
      return { success: true, action: 'strip_all' };
    }

    const member = prefetchedMember ?? (await guild.members.fetch(executor.id).catch(() => null));
    if (member === null) {
      return { success: false, reason: 'User left server' };
    }

    const botMember = guild.members.me;
    const action = config.userAction ?? 'timeout';

    if (action === 'ban' && botMember?.permissions.has(PermissionFlagsBits.BanMembers) !== true) {
      return { success: false, reason: 'Missing BAN_MEMBERS Permission' };
    }
    if (action === 'kick' && botMember?.permissions.has(PermissionFlagsBits.KickMembers) !== true) {
      return { success: false, reason: 'Missing KICK_MEMBERS Permission' };
    }
    if (
      action === 'timeout' &&
      botMember?.permissions.has(PermissionFlagsBits.ModerateMembers) !== true
    ) {
      return { success: false, reason: 'Missing MODERATE_MEMBERS Permission' };
    }

    if (!member.manageable) {
      return { success: false, reason: 'Role Hierarchy' };
    }

    const reason = 'AntiNuke: Threshold exceeded';
    if (action === 'ban') {
      await member.ban({ reason });
    } else if (action === 'kick') {
      await member.kick(reason);
    } else if (action === 'timeout') {
      const duration = (config.timeoutMinutes ?? 30) * 60 * 1000;
      await member.timeout(duration, reason);
    }

    return { success: true, action };
  } catch (err: unknown) {
    logger.error(`[AntiNuke] punishment failed: ${formatError(err)}`);
    return { success: false, reason: formatError(err) };
  }
}

// formats human-readable action summary for antinuke alerts
function getActionsTakenMessage(type: 'bot' | 'user', config: Partial<AntiNukeSettings>): string {
  if (type === 'bot') {
    return 'Bot stripped of dangerous permissions (managed roles edited, non-managed roles removed)';
  }
  const action = (config.userAction ?? 'timeout').toUpperCase();
  let msg: string;
  if (action === 'TIMEOUT') {
    msg = `User timed out for ${String(config.timeoutMinutes ?? 30)} minutes`;
  } else if (action === 'KICK') {
    msg = 'User kicked from server';
  } else if (action === 'BAN') {
    msg = 'User banned from server';
  } else {
    msg = `Action configured: ${action}`;
  }
  return `${msg}; dangerous roles stripped`;
}

// restores previously stripped roles and managed permissions from redis or local json snapshot
async function restoreUserPermissions(
  guild: Guild,
  userId: string,
): Promise<RestorePermissionsResult> {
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
    for (const roleData of snapshot.strippedRoles.filter((r) => !r.managed)) {
      const role = guild.roles.cache.get(roleData.id);
      if (role === undefined) {
        errors.push(`Role @${roleData.name} no longer exists`);
        continue;
      }
      rolesToAdd.push(role);
    }

    if (rolesToAdd.length > 0) {
      try {
        await member.roles.add(rolesToAdd, 'AntiNuke: Restoring stripped roles');
        restoredCount += rolesToAdd.length;
      } catch (err: unknown) {
        errors.push(`Failed to restore roles: ${formatError(err)}`);
      }
    }

    for (const roleData of snapshot.strippedRoles.filter((r) => r.managed)) {
      const role = guild.roles.cache.get(roleData.id);
      if (role === undefined) {
        errors.push(`Managed role @${roleData.name} no longer exists`);
        continue;
      }
      try {
        await role.setPermissions(
          BigInt(roleData.permissions),
          'AntiNuke: Restoring managed role permissions',
        );
        restoredCount += 1;
      } catch (err: unknown) {
        errors.push(`Failed to restore permissions for @${roleData.name}: ${formatError(err)}`);
      }
    }

    return {
      success: restoredCount > 0,
      restoredCount,
      errors,
    };
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to restore user permissions: ${formatError(err)}`);
    return {
      success: false,
      restoredCount: 0,
      errors: [formatError(err)],
    };
  }
}

export {
  stripDangerousRoles,
  executePunishment,
  getActionsTakenMessage,
  DANGEROUS_PERMISSIONS,
  restoreUserPermissions,
};
export default {
  stripDangerousRoles,
  executePunishment,
  getActionsTakenMessage,
  DANGEROUS_PERMISSIONS,
  restoreUserPermissions,
};
