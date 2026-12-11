import {
  AuditLogEvent,
  Guild,
  GuildMember,
  PermissionFlagsBits,
  Role,
  User,
} from 'discord.js';
import { ActionType } from '../../../types/antiraid';
import { logger } from '../../../utils/logger';
import { APASettings, DANGEROUS_PERMISSIONS } from './config';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getAuditLogType(actionType: ActionType): AuditLogEvent | null {
  const mapping: Record<string, AuditLogEvent> = {
    ROLE_CREATE: AuditLogEvent.RoleCreate,
    ROLE_UPDATE: AuditLogEvent.RoleUpdate,
    ROLE_ASSIGN: AuditLogEvent.MemberRoleUpdate,
  };
  return mapping[actionType] ?? null;
}

// resolves the executor from guild audit logs with bounded timeout
async function findExecutor(
  guild: Guild,
  actionType: ActionType,
  role: Role,
  eventData: { member?: GuildMember } | Role,
  auditLogTimeout = 5000,
): Promise<User | null> {
  try {
    const auditLogType = getAuditLogType(actionType);
    if (auditLogType === null) return null;

    const auditLogs = await Promise.race([
      guild.fetchAuditLogs({
        type: auditLogType,
        limit: 5,
      }),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Timeout'));
        }, auditLogTimeout);
        timer.unref();
      }),
    ]);

    const relevantEntry = auditLogs.entries.find((entry) => {
      const targetObj = entry.target as { id?: string } | null;
      const isRecent = Date.now() - entry.createdTimestamp < 10_000;
      if (!isRecent || targetObj === null) return false;
      if (actionType === 'ROLE_CREATE' || actionType === 'ROLE_UPDATE') {
        return targetObj.id === role.id;
      }
      if (actionType === 'ROLE_ASSIGN' && 'member' in eventData && eventData.member !== undefined) {
        return targetObj.id === eventData.member.id;
      }
      return false;
    });

    const executor = relevantEntry?.executor;
    return executor instanceof User ? executor : null;
  } catch (error: unknown) {
    const msg = formatError(error);
    if (msg !== 'Timeout') {
      logger.error(`[APA] error fetching audit logs in ${guild.id}: ${msg}`);
    }
    return null;
  }
}

function isTrusted(user: User, guild: Guild, config: Partial<APASettings>): boolean {
  if (user.id === guild.ownerId) return true;
  if (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(user.id)) return true;
  if (Array.isArray(config.whitelistedUsers) && config.whitelistedUsers.includes(user.id)) {
    return true;
  }

  const member = guild.members.cache.get(user.id);
  if (member !== undefined && Array.isArray(config.trustedRoles)) {
    return config.trustedRoles.some((roleId) => member.roles.cache.has(roleId));
  }
  return false;
}

function hasDangerousPermissions(role: Role): boolean {
  return DANGEROUS_PERMISSIONS.some((perm) => role.permissions.has(perm));
}

function getDangerousPermissions(role: Role): bigint[] {
  return DANGEROUS_PERMISSIONS.filter((perm) => role.permissions.has(perm));
}

function getAddedDangerousPermissions(oldRole: Role, newRole: Role): bigint[] {
  const oldDangerousPerms = getDangerousPermissions(oldRole);
  const newDangerousPerms = getDangerousPermissions(newRole);
  return newDangerousPerms.filter((perm) => !oldDangerousPerms.includes(perm));
}

function isSelfAssignment(
  executor: User,
  eventData: { member?: GuildMember } | Role,
): boolean {
  if (!('member' in eventData) || eventData.member === undefined) return false;
  return executor.id === eventData.member.id;
}

function canPunish(
  guild: Guild,
  targetMember: GuildMember,
): { success: boolean; reason?: string } {
  const botMember = guild.members.me;
  if (botMember === null) {
    return { success: false, reason: 'Cannot fetch bot member' };
  }
  if (targetMember.id === guild.ownerId) {
    return { success: false, reason: 'Cannot punish server owner' };
  }
  if (botMember.roles.highest.position <= targetMember.roles.highest.position) {
    return { success: false, reason: 'Target has equal or higher role than bot' };
  }
  return { success: true };
}

// validates bot permissions in the guild, safely handling null guild.members.me
function validateBotPermissions(guild: Guild): {
  hasEssentialPerms: boolean;
  missingPermissions: { name: string; critical: boolean }[];
  rolePosition: number;
} {
  const botMember = guild.members.me;
  const requiredPerms = [
    { perm: PermissionFlagsBits.ManageRoles, name: 'Manage Roles', critical: true },
    { perm: PermissionFlagsBits.ViewAuditLog, name: 'View Audit Log', critical: true },
    {
      perm: PermissionFlagsBits.ModerateMembers,
      name: 'Moderate Members (Timeout)',
      critical: false,
    },
    { perm: PermissionFlagsBits.KickMembers, name: 'Kick Members', critical: false },
    { perm: PermissionFlagsBits.BanMembers, name: 'Ban Members', critical: false },
  ];

  if (botMember === null) {
    return {
      hasEssentialPerms: false,
      missingPermissions: requiredPerms.map(({ name, critical }) => ({ name, critical })),
      rolePosition: 0,
    };
  }

  const missingPermissions: { name: string; critical: boolean }[] = [];
  for (const { perm, name, critical } of requiredPerms) {
    if (!botMember.permissions.has(perm)) {
      missingPermissions.push({ name, critical });
    }
  }

  return {
    hasEssentialPerms: !missingPermissions.some((p) => p.critical),
    missingPermissions,
    rolePosition: botMember.roles.highest.position,
  };
}

export {
  getAuditLogType,
  findExecutor,
  isTrusted,
  hasDangerousPermissions,
  getDangerousPermissions,
  getAddedDangerousPermissions,
  isSelfAssignment,
  canPunish,
  validateBotPermissions,
};
export default {
  getAuditLogType,
  findExecutor,
  isTrusted,
  hasDangerousPermissions,
  getDangerousPermissions,
  getAddedDangerousPermissions,
  isSelfAssignment,
  canPunish,
  validateBotPermissions,
};
