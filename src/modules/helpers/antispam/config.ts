import { GuildMember, PermissionFlagsBits } from 'discord.js';
import { GuildId, UserId } from '../../../types/antiraid';

export interface AntiSpamSettings {
  enabled: boolean;
  messageSpamEnabled: boolean;
  messageCount: number;
  messageTimeWindow: number;
  linkSpamEnabled: boolean;
  linkAction: 'warn' | 'instant' | string;
  blockAllLinks: boolean;
  blockedDomains: string[];
  imageSpamEnabled: boolean;
  imageCount: number;
  imageTimeWindow: number;
  webhookSpamEnabled: boolean;
  webhookMessageCount: number;
  webhookTimeWindow: number;
  punishmentType: 'timeout' | 'kick' | 'ban' | string;
  timeoutDuration: number;
  timeoutMinutes?: number;
  maxStrikes: number;
  strikeExpiry: number;
  sendWarningInChannel: boolean;
  deleteWarningAfter: number;
  sendWarningDM: boolean;
  trustedUsers: string[];
  trustedRoles: string[];
  bypassRoles: string[];
  notifyOwner: boolean;
  logChannelId: string | null;
  deleteSpamMessages: boolean;
  batchDeleteDelay: number;
  punishmentLockTime: number;
  notificationDebounce: number;
  debug: boolean;
  [key: string]: unknown;
}

// returns default antispam guild configuration
function getDefaultConfig(): AntiSpamSettings {
  return {
    enabled: true,
    messageSpamEnabled: true,
    messageCount: 3,
    messageTimeWindow: 3,
    linkSpamEnabled: true,
    linkAction: 'warn',
    blockAllLinks: false,
    blockedDomains: ['discord.gg', 'grabify.link', 'iplogger.org', 'bit.ly', 'tinyurl.com'],
    imageSpamEnabled: false,
    imageCount: 3,
    imageTimeWindow: 5,
    webhookSpamEnabled: true,
    webhookMessageCount: 3,
    webhookTimeWindow: 5,
    punishmentType: 'timeout',
    timeoutDuration: 300,
    maxStrikes: 3,
    strikeExpiry: 10800,
    sendWarningInChannel: true,
    deleteWarningAfter: 3,
    sendWarningDM: true,
    trustedUsers: [],
    trustedRoles: [],
    bypassRoles: [],
    notifyOwner: true,
    logChannelId: null,
    deleteSpamMessages: true,
    batchDeleteDelay: 500,
    punishmentLockTime: 5000,
    notificationDebounce: 10000,
    debug: false,
  };
}

// builds o(1) lookup sets for trusted users and roles per guild
function buildTrustedSets(
  guildId: GuildId,
  config: Partial<AntiSpamSettings>,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): void {
  trustedUsersSets.set(guildId, new Set(config.trustedUsers ?? []));
  trustedRolesSets.set(
    guildId,
    new Set([...(config.trustedRoles ?? []), ...(config.bypassRoles ?? [])]),
  );
}

// checks whether a guild member has admin or manage messages permissions, safe on null webhook members
function hasAdminPermissions(member: GuildMember | null | undefined): boolean {
  if (member === null || member === undefined) return false;
  return (
    member.permissions.has(PermissionFlagsBits.ManageMessages) ||
    member.permissions.has(PermissionFlagsBits.Administrator)
  );
}

// checks whether a guild member is in the antispam whitelist, safe on null webhook members
function isWhitelisted(
  member: GuildMember | null | undefined,
  guildId: GuildId,
  _config: Partial<AntiSpamSettings>,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): boolean {
  if (member === null || member === undefined) return false;

  const trustedUsers = trustedUsersSets.get(guildId);
  if (trustedUsers?.has(member.id) === true) return true;

  const trustedRoles = trustedRolesSets.get(guildId);
  if (trustedRoles !== undefined) {
    for (const roleId of member.roles.cache.keys()) {
      if (trustedRoles.has(roleId)) return true;
    }
  }
  return false;
}

function isTrustedFast(
  member: GuildMember | null | undefined,
  guildId: GuildId,
  config: Partial<AntiSpamSettings>,
  trustedUsersSets: Map<GuildId, Set<UserId>>,
  trustedRolesSets: Map<GuildId, Set<string>>,
): boolean {
  return (
    hasAdminPermissions(member) ||
    isWhitelisted(member, guildId, config, trustedUsersSets, trustedRolesSets)
  );
}

export { getDefaultConfig, buildTrustedSets, isTrustedFast, hasAdminPermissions, isWhitelisted };
export default {
  getDefaultConfig,
  buildTrustedSets,
  isTrustedFast,
  hasAdminPermissions,
  isWhitelisted,
};
