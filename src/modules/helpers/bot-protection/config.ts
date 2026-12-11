import { Guild, User } from 'discord.js';

export interface BotProtectionSettings {
  enabled: boolean;
  minAccountAge: number;
  checkUnverified: boolean;
  trustedUsers: string[];
  trustedRoles: string[];
  bypassTrusted: boolean;
  punishmentActions: string[];
  timeoutDuration: number;
  notifyOwner: boolean;
  logChannelId: string | null;
  logActions: boolean;
  debug: boolean;
  whitelistedBots: string[];
  whitlistedBots?: string[];
  autoKickBots: boolean;
  punishAdders: boolean;
  [key: string]: unknown;
}

function getDefaultConfig(): BotProtectionSettings {
  return {
    enabled: true,
    minAccountAge: 168,
    checkUnverified: true,
    trustedUsers: [],
    trustedRoles: [],
    bypassTrusted: true,
    punishmentActions: ['kick_bot', 'remove_roles_adder', 'timeout_adder'],
    timeoutDuration: 3600,
    notifyOwner: true,
    logChannelId: null,
    logActions: true,
    debug: false,
    whitelistedBots: [],
    autoKickBots: true,
    punishAdders: true,
  };
}

// normalizes legacy whitlistedBots typo alongside canonical whitelistedBots into a deduplicated array
function normalizeBotProtectionConfig(
  raw: Partial<BotProtectionSettings> | undefined,
): BotProtectionSettings {
  const defaults = getDefaultConfig();
  const merged: BotProtectionSettings = {
    ...defaults,
    ...(raw ?? {}),
  };

  const canonical = Array.isArray(merged.whitelistedBots) ? merged.whitelistedBots : [];
  const legacy = Array.isArray(merged.whitlistedBots) ? merged.whitlistedBots : [];
  const combined = Array.from(new Set([...canonical, ...legacy]));

  merged.whitelistedBots = combined;
  delete merged.whitlistedBots;
  return merged;
}

function isTrustedUser(
  user: User,
  guild: Guild,
  config: Partial<BotProtectionSettings>,
): boolean {
  if (user.id === guild.ownerId) return true;
  if (config.bypassTrusted !== true) return false;
  if (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(user.id)) {
    return true;
  }
  const member = guild.members.cache.get(user.id);
  if (member !== undefined && Array.isArray(config.trustedRoles) && config.trustedRoles.length > 0) {
    if (config.trustedRoles.some((roleId) => member.roles.cache.has(roleId))) {
      return true;
    }
  }
  return false;
}

export { getDefaultConfig, normalizeBotProtectionConfig, isTrustedUser };
export default {
  getDefaultConfig,
  normalizeBotProtectionConfig,
  isTrustedUser,
};
