import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  Collection,
  Message,
  PermissionResolvable,
} from 'discord.js';
import type { AutoModConfig } from './antiraid';

// metadata persisted in redis (aero:btn:{customId}) and local module json for interactive buttons
export interface ButtonMetadata {
  customId: string;
  type: string;
  guildId: string;
  userId?: string;
  ownerId?: string | null;
  roleId?: string;
  botId?: string;
  targetId?: string;
  authorizedIds?: string[];
  relatedMessages?: { channelId: string; messageId: string }[];
  createdAt: number;
  expiresAt: number;
  data?: Record<string, unknown>;
}

// normalized slash or context-menu command shape stored in client.slashCommands
export interface SlashCommandEntry {
  data: {
    name: string;
    description?: string;
    default_member_permissions?: string | number | bigint | null;
    toJSON?: () => Record<string, unknown>;
    [key: string]: unknown;
  };
  category?: string;
  execute: (
    interaction: ChatInputCommandInteraction,
    client: ExtendedClient,
  ) => unknown;
  autocomplete?: (interaction: AutocompleteInteraction) => unknown;
  [key: string]: unknown;
}

// normalized prefix command shape stored in client.prefixCommands
export interface PrefixCommandEntry {
  name: string;
  description?: string;
  aliases?: string[];
  permissions?: PermissionResolvable;
  cooldown?: number;
  category?: string;
  execute: (
    message: Message,
    args: string[],
    client: ExtendedClient,
  ) => unknown;
  [key: string]: unknown;
}

// cached afk document keyed by guildId-userId in client.afkCache
export interface AfkEntry {
  guildId: string;
  userId: string;
  reason: string;
  timestamp: Date | number | string;
  [key: string]: unknown;
}

// lightweight interface for optional redis cache attachment on the discord client
export interface ClientRedisCacheHandle {
  getOrHydrate: <T>(
    key: string,
    ttlSeconds: number,
    hydrateFn: () => Promise<T | null>,
    l1Cache?: { get(k: string): T | undefined; set(k: string, v: T): void },
  ) => Promise<T | null>;
  writeThrough: <T>(
    key: string,
    ttlSeconds: number,
    value: T,
    persistFn: (val: T) => Promise<boolean>,
    l1Cache?: { set(k: string, v: T): void },
  ) => Promise<boolean>;
  invalidate: (
    key: string,
    l1Cache?: { delete?(k: string): void; del?(k: string): void },
  ) => Promise<void>;
}

// lightweight interface for optional automod engine attachment on the discord client
export interface ClientAutoModHandle {
  getConfig: (guildId: string) => AutoModConfig;
  getConfigAsync: (guildId: string) => Promise<AutoModConfig>;
  updateConfig: (guildId: string, partial: Partial<AutoModConfig>) => Promise<AutoModConfig>;
  handleMessage: (message: Message) => Promise<boolean>;
  getStatus: (guildId: string) => Record<string, unknown>;
  toggleModule: (guildId: string, enabled: boolean) => Promise<boolean>;
}

// extended discord.js client carrying command collections, l1 caches, and optional service handles
export interface ExtendedClient extends Client {
  slashCommands: Collection<string, SlashCommandEntry>;
  prefixCommands: Collection<string, PrefixCommandEntry>;
  afkCache: Collection<string, AfkEntry>;
  prefixCache: Map<string, string>;
  automod?: ClientAutoModHandle;
  redisCache?: ClientRedisCacheHandle;
}

