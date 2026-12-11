import { GuildMember, User } from 'discord.js';
import type { ExtendedClient, ButtonMetadata } from './client';

export type GuildId = string;
export type UserId = string;

export type { ButtonMetadata };

// common contract implemented across all seven protection modules and coordinated by AntiRaidManager
export interface AntiRaidModuleInterface {
  getStatus?: (guildId: GuildId) => unknown;
  getConfig?: (guildId: GuildId) => { enabled: boolean; [key: string]: unknown };
  getConfigAsync?: (guildId: GuildId) => Promise<{ enabled: boolean; [key: string]: unknown }>;
  updateConfig?: (
    guildId: GuildId,
    newConfig: Record<string, unknown>,
  ) => unknown;
  toggleModule?: (guildId: GuildId, enabled: boolean) => unknown;
  disable?: (guildId: GuildId) => unknown;
  shutdown?: () => unknown;
  syncConfigs?: () => unknown;
  handleBotJoin?: (member: GuildMember, inviter?: User | null) => void;
  handleMemberJoin?: (member: GuildMember) => void;
  setClient?: (client: ExtendedClient) => void;
}

export type ActionType =
  | 'CHANNEL_DELETE'
  | 'CHANNEL_CREATE'
  | 'ROLE_DELETE'
  | 'EMOJI_DELETE'
  | 'STICKER_DELETE'
  | 'WEBHOOK_CREATE'
  | 'WEBHOOK_UPDATE'
  | 'ROLE_CREATE'
  | 'ROLE_UPDATE'
  | 'ROLE_ASSIGN'
  | 'MESSAGE_SPAM'
  | 'LINK_SPAM'
  | 'IMAGE_SPAM'
  | (string & {});

export type PunishmentAction = 'timeout' | 'kick' | 'ban' | 'strip' | 'none';

export type AutoModAction = 'delete' | 'warn' | 'timeout' | 'kick';

// persistent per-guild automod configuration stored in redis (aero:cfg:automod:{guildId}) and mongodb
export interface AutoModConfig {
  enabled: boolean;
  badWordsEnabled: boolean;
  badWords: string[];
  inviteLinksEnabled: boolean;
  capsFilterEnabled: boolean;
  capsThresholdPercent: number;
  mentionSpamEnabled: boolean;
  maxMentions: number;
  zalgoEnabled: boolean;
  action: AutoModAction;
  timeoutSeconds: number;
  exemptRoles: string[];
  exemptChannels: string[];
  logChannelId: string | null;
}

// base fields shared across antiraid protection module guild configurations
export interface BaseGuildConfig {
  enabled: boolean;
  whitelistedUsers?: UserId[];
  whitelistedBots?: UserId[];
  whitelistedRoles?: string[];
  trustedUsers?: UserId[];
  logChannelId?: string | null;
  [key: string]: unknown;
}

// configuration contract for antinuke protection including sticker deletion thresholds
export interface AntiNukeConfig extends BaseGuildConfig {
  punishment?: PunishmentAction;
  thresholds?: {
    channelDelete?: number;
    channelCreate?: number;
    roleDelete?: number;
    roleCreate?: number;
    emojiDelete?: number;
    stickerDelete?: number;
    webhookCreate?: number;
    botChannelDelete?: number;
    botRoleDelete?: number;
    botStickerDelete?: number;
    [key: string]: number | undefined;
  };
}

// configuration contract for antispam protection
export interface AntiSpamConfig extends BaseGuildConfig {
  maxMessages?: number;
  timeWindow?: number;
  linkAction?: string;
  punishment?: PunishmentAction;
}

// configuration contract for anti-permission-abuse (apa)
export interface APAConfig extends BaseGuildConfig {
  punishment?: PunishmentAction;
  stripDangerousPermissions?: boolean;
}

// configuration contract for anti-mass-action (ama)
export interface AMAConfig extends BaseGuildConfig {
  punishment?: PunishmentAction;
  kickThreshold?: number;
  banThreshold?: number;
}

// configuration contract for bot-protection
export interface BotProtectionConfig extends BaseGuildConfig {
  action?: PunishmentAction;
  allowVerifiedBots?: boolean;
}

// configuration contract for account age verification (ageverify)
export interface AgeVerifyConfig extends BaseGuildConfig {
  minAccountAgeDays?: number;
  action?: PunishmentAction;
}

// configuration contract for mass-join raid mitigation
export interface MassJoinConfig extends BaseGuildConfig {
  joinThreshold?: number;
  timeWindowSeconds?: number;
  action?: PunishmentAction;
}

