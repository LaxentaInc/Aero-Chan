import { Guild, Role } from 'discord.js';
import { logger } from '../../../utils/logger';
import { getPermissionName } from './config';
import {
  clearRoleNeutralizationAsync,
  loadRoleNeutralizationAsync,
  saveRoleNeutralizationAsync,
} from './storage';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// strips dangerous permissions from a created or edited role and stores snapshot in redis and json
async function neutralizeRole(
  role: Role,
  dangerousPerms: bigint[],
): Promise<{
  success: boolean;
  reason?: string;
  hierarchyIssue?: boolean;
  removedPerms?: string[];
}> {
  try {
    const guild = role.guild;
    const botMember = guild.members.me;

    if (botMember === null) {
      return { success: false, reason: 'Bot member not found' };
    }

    if (botMember.roles.highest.position <= role.position) {
      return {
        success: false,
        reason: 'Role hierarchy issue',
        hierarchyIssue: true,
      };
    }

    const originalPerms = role.permissions.bitfield.toString();
    let newPermissions = role.permissions;
    for (const perm of dangerousPerms) {
      newPermissions = newPermissions.remove(perm);
    }

    await role.setPermissions(newPermissions, 'APA: Dangerous permissions removed');

    await saveRoleNeutralizationAsync(guild.id, role.id, {
      originalPerms,
      removedPerms: dangerousPerms.map((p) => p.toString()),
      roleName: role.name,
    });

    return {
      success: true,
      removedPerms: dangerousPerms.map((p) => getPermissionName(p)),
    };
  } catch (err: unknown) {
    logger.error(`[APA] failed to neutralize role ${role.name}: ${formatError(err)}`);
    return {
      success: false,
      reason: formatError(err),
    };
  }
}

// restores neutralized role permissions lazily from redis first, falling back to local json
async function restoreRolePermissions(
  guild: Guild,
  roleId: string,
): Promise<{ success: boolean; reason?: string; roleName?: string }> {
  try {
    const role = guild.roles.cache.get(roleId);
    if (role === undefined) {
      return { success: false, reason: 'Role no longer exists' };
    }

    const snapshot = await loadRoleNeutralizationAsync(guild.id, roleId);
    if (snapshot === null || snapshot.originalPerms.length === 0) {
      return { success: false, reason: 'No stored neutralization data for this role' };
    }

    const botMember = guild.members.me;
    if (botMember === null) {
      return { success: false, reason: 'Bot member not found' };
    }

    if (botMember.roles.highest.position <= role.position) {
      return { success: false, reason: 'Role hierarchy prevents restoration' };
    }

    await role.setPermissions(BigInt(snapshot.originalPerms), 'APA: Permissions restored by owner');
    await clearRoleNeutralizationAsync(guild.id, roleId);

    return {
      success: true,
      roleName: role.name,
    };
  } catch (err: unknown) {
    logger.error(`[APA] failed to restore role permissions: ${formatError(err)}`);
    return {
      success: false,
      reason: formatError(err),
    };
  }
}

function canNeutralizeRole(guild: Guild, role: Role): { success: boolean; reason?: string } {
  const botMember = guild.members.me;
  if (botMember === null) {
    return { success: false, reason: 'Cannot fetch bot member' };
  }
  if (botMember.roles.highest.position <= role.position) {
    return {
      success: false,
      reason: `Bot's role (position ${String(botMember.roles.highest.position)}) is not above target role (position ${String(role.position)})`,
    };
  }
  return { success: true };
}

export { neutralizeRole, restoreRolePermissions, canNeutralizeRole };
export default {
  neutralizeRole,
  restoreRolePermissions,
  canNeutralizeRole,
};
