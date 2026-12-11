export interface AMASettings {
  enabled: boolean;
  botKickThreshold: number;
  botBanThreshold: number;
  kickThreshold: number;
  banThreshold: number;
  timeWindow: number;
  trustedUsers: string[];
  trustedRoles: string[];
  bypassTrusted: boolean;
  punishmentActions: string[];
  timeoutDuration: number;
  notifyOwner: boolean;
  logChannelId: string | null;
  logActions: boolean;
  debug: boolean;
  [key: string]: unknown;
}

const defaultConfig: AMASettings = {
  enabled: true,
  botKickThreshold: 2,
  botBanThreshold: 2,
  kickThreshold: 3,
  banThreshold: 3,
  timeWindow: 120,
  trustedUsers: [],
  trustedRoles: [],
  bypassTrusted: true,
  punishmentActions: ['remove_roles', 'timeout'],
  timeoutDuration: 600,
  notifyOwner: true,
  logChannelId: null,
  logActions: true,
  debug: false,
};

function getDefaultConfig(): AMASettings {
  return {
    ...defaultConfig,
    trustedUsers: [...defaultConfig.trustedUsers],
    trustedRoles: [...defaultConfig.trustedRoles],
    punishmentActions: [...defaultConfig.punishmentActions],
  };
}

export { getDefaultConfig, defaultConfig };
export default {
  getDefaultConfig,
  defaultConfig,
};
