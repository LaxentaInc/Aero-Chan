import { Guild, GuildMember, PermissionFlagsBits } from 'discord.js';
import { logger } from '../../../utils/logger';
import type { AMASettings } from './config';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function executePunishment(
  member: GuildMember,
  _guild: Guild,
  action: string,
  config: AMASettings,
): Promise<{ success: boolean; action: string }> {
  const moduleName = 'mass-action-protection';
  try {
    switch (action) {
      case 'remove_roles': {
        const rolesToRemove = member.roles.cache.filter((role) => role.id !== member.guild.id);
        if (rolesToRemove.size > 0) {
          await member.roles.remove(rolesToRemove, 'Mass action violation - role removal');
          return { success: true, action: `Removed ${String(rolesToRemove.size)} roles` };
        }
        return { success: false, action: 'No roles to remove' };
      }
      case 'timeout':
        await member.timeout(config.timeoutDuration * 1000, 'Mass action violation - timeout');
        return { success: true, action: `Timed out for ${String(config.timeoutDuration)}s` };
      case 'kick':
        await member.kick('Mass action violation - kicked');
        return { success: true, action: 'Kicked from server' };
      case 'ban':
        await member.ban({ reason: 'Mass action violation - banned', deleteMessageSeconds: 0 });
        return { success: true, action: 'Banned from server' };
      case 'notify':
        return { success: true, action: 'Owner notified' };
      default:
        return { success: false, action: `Unknown action: ${action}` };
    }
  } catch (error: unknown) {
    logger.error(
      `[${moduleName}] failed to execute ${action} on ${member.user.username}: ${formatError(error)}`,
    );
    return { success: false, action: `Failed: ${formatError(error)}` };
  }
}

async function stripDangerousRoles(
  member: GuildMember,
  guild: Guild,
): Promise<{ success: boolean; removedCount?: number; roles?: string[]; reason?: string; error?: string }> {
  const moduleName = 'mass-action-protection';
  try {
    const dangerousPermissions = [
      PermissionFlagsBits.Administrator,
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.ManageWebhooks,
    ];

    const dangerousRoles = member.roles.cache.filter(
      (role) =>
        role.id !== guild.id &&
        role.permissions.any(dangerousPermissions) &&
        role.editable,
    );

    if (dangerousRoles.size === 0) {
      return {
        success: true,
        removedCount: 0,
        reason: 'No dangerous roles found or editable',
      };
    }

    await member.roles.remove(
      dangerousRoles,
      'Anti-Nuke Emergency: Stripping dangerous privileges before punishment',
    );
    return {
      success: true,
      removedCount: dangerousRoles.size,
      roles: dangerousRoles.map((r) => r.name),
    };
  } catch (error: unknown) {
    logger.error(`[${moduleName}] failed to strip dangerous roles: ${formatError(error)}`);
    return { success: false, error: formatError(error) };
  }
}

export { executePunishment, stripDangerousRoles };
export default {
  executePunishment,
  stripDangerousRoles,
};
