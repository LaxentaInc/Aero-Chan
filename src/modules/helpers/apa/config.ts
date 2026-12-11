import { PermissionFlagsBits } from 'discord.js';

export interface APASettings {
  enabled: boolean;
  trustedUsers: string[];
  trustedRoles: string[];
  whitelistedUsers: string[];
  dangerousPermissions: string[];
  monitorRoleCreation: boolean;
  monitorRoleUpdates: boolean;
  monitorRoleAssignments: boolean;
  punishment: string;
  timeoutMinutes: number;
  stripExecutorRoles: boolean;
  monitorBots: boolean;
  notifyOwner: boolean;
  notifyOnPermissionFailure: boolean;
  logChannelId: string | null;
  punishmentCooldown: number;
  auditLogCacheDuration: number;
  auditLogTimeout: number;
  debug: boolean;
  [key: string]: unknown;
}

const DANGEROUS_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageGuildExpressions,
] as const;

const DANGEROUS_PERMISSION_NAMES = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'BanMembers',
  'KickMembers',
  'ManageWebhooks',
  'ManageGuildExpressions',
];

const defaultConfig: APASettings = {
  enabled: true,
  trustedUsers: [],
  trustedRoles: [],
  whitelistedUsers: [],
  dangerousPermissions: DANGEROUS_PERMISSION_NAMES,
  monitorRoleCreation: true,
  monitorRoleUpdates: true,
  monitorRoleAssignments: true,
  punishment: 'timeout',
  timeoutMinutes: 30,
  stripExecutorRoles: true,
  monitorBots: true,
  notifyOwner: true,
  notifyOnPermissionFailure: true,
  logChannelId: null,
  punishmentCooldown: 300,
  auditLogCacheDuration: 2000,
  auditLogTimeout: 5000,
  debug: false,
};

function getDefaultConfig(): APASettings {
  return {
    ...defaultConfig,
    trustedUsers: [...defaultConfig.trustedUsers],
    trustedRoles: [...defaultConfig.trustedRoles],
    whitelistedUsers: [...defaultConfig.whitelistedUsers],
    dangerousPermissions: [...defaultConfig.dangerousPermissions],
  };
}

function getPermissionName(permBigInt: bigint): string {
  const permMap: Record<string, string> = {
    [String(PermissionFlagsBits.Administrator)]: 'Administrator',
    [String(PermissionFlagsBits.ManageGuild)]: 'Manage Server',
    [String(PermissionFlagsBits.ManageRoles)]: 'Manage Roles',
    [String(PermissionFlagsBits.ManageChannels)]: 'Manage Channels',
    [String(PermissionFlagsBits.BanMembers)]: 'Ban Members',
    [String(PermissionFlagsBits.KickMembers)]: 'Kick Members',
    [String(PermissionFlagsBits.ManageWebhooks)]: 'Manage Webhooks',
    [String(PermissionFlagsBits.ManageGuildExpressions)]: 'Manage Emojis/Stickers',
  };
  return permMap[String(permBigInt)] ?? 'Unknown Permission';
}

export {
  getDefaultConfig,
  defaultConfig,
  DANGEROUS_PERMISSIONS,
  DANGEROUS_PERMISSION_NAMES,
  getPermissionName,
};
export default {
  getDefaultConfig,
  defaultConfig,
  DANGEROUS_PERMISSIONS,
  DANGEROUS_PERMISSION_NAMES,
  getPermissionName,
};
