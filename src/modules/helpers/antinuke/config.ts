// default configuration for antinuke protection including sticker deletion thresholds
export interface AntiNukeSettings {
  enabled: boolean;
  botChannelDelete: number;
  botChannelCreate: number;
  botRoleDelete: number;
  botEmojiDelete: number;
  botStickerDelete: number;
  botWebhookCreate: number;
  botWebhookUpdate: number;
  channelDelete: number;
  channelCreate: number;
  emojiDelete: number;
  stickerDelete: number;
  roleDelete: number;
  webhookCreate: number;
  webhookUpdate: number;
  botAction: string;
  userAction: string;
  timeoutMinutes: number;
  trustedUsers: string[];
  trustedRoles: string[];
  whitelistedUsers: string[];
  whitelistedBots: string[];
  tryRestore: boolean;
  notifyOwner: boolean;
  logChannel: string | null;
  logChannelId?: string | null;
  timeWindow?: number;
  [key: string]: unknown;
}

const defaultConfig: AntiNukeSettings = {
  enabled: true,
  // bot thresholds (strict because bots execute rapidly)
  botChannelDelete: 2,
  botChannelCreate: 3,
  botRoleDelete: 2,
  botEmojiDelete: 2,
  botStickerDelete: 2,
  botWebhookCreate: 2,
  botWebhookUpdate: 3,
  // user thresholds
  channelDelete: 5,
  channelCreate: 8,
  emojiDelete: 5,
  stickerDelete: 5,
  roleDelete: 5,
  webhookCreate: 3,
  webhookUpdate: 5,
  // punishments
  botAction: 'strip',
  userAction: 'timeout',
  timeoutMinutes: 30,
  // whitelist and trusted lists
  trustedUsers: [],
  trustedRoles: [],
  whitelistedUsers: [],
  whitelistedBots: [],
  // features
  tryRestore: true,
  notifyOwner: true,
  logChannel: null,
  logChannelId: null,
};

function getDefaultConfig(): AntiNukeSettings {
  return {
    ...defaultConfig,
    trustedUsers: [...defaultConfig.trustedUsers],
    trustedRoles: [...defaultConfig.trustedRoles],
    whitelistedUsers: [...defaultConfig.whitelistedUsers],
    whitelistedBots: [...defaultConfig.whitelistedBots],
  };
}

export { getDefaultConfig, defaultConfig };
export default {
  getDefaultConfig,
  defaultConfig,
};
