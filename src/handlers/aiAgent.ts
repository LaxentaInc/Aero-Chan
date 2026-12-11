import {
  ApplicationCommandOptionType,
  Channel,
  Collection,
  ChatInputCommandInteraction,
  Guild,
  GuildMember,
  Message,
  MessageCreateOptions,
  MessageEditOptions,
  MessageFlags,
  PermissionFlagsBits,
  PermissionResolvable,
  PermissionsBitField,
  Role,
  TextBasedChannel,
  User,
} from 'discord.js';
import { logger } from '../utils/logger';
import { createPlainEmbed } from '../utils/plainEmbed';
import { getRedisClient } from '../utils/redisClient';
import {
  buildCommandCatalog,
  type CommandCatalogEntry,
  fuzzyMatchCommand,
  isOperatorOnlyCommandName,
} from '../utils/commandIndex';
import {
  type InterpretAction,
  type InterpretOptions,
  type InterpretResult,
  interpretCommand,
} from '../utils/openrouterInterpreter';
import type {
  ExtendedClient,
  PrefixCommandEntry,
  SlashCommandEntry,
} from '../types/client';

const SUSPEND_DURATION_SECONDS = 86_400;
const SUSPEND_DURATION_MS = SUSPEND_DURATION_SECONDS * 1000;
const SUSPENSION_NOTICE_COOLDOWN_MS = 30_000;
const MAX_QUEUED_PER_USER = 3;
const AI_SUSPEND_KEY_PREFIX = 'aero:ai:suspend:';

interface QueuedAgentTask {
  context: AgentContext;
  requestText: string;
  client: ExtendedClient;
  options: AgentExecutionOptions;
  resolve: (summary: AgentExecutionSummary) => void;
  reject: (error: unknown) => void;
}

const activeUsers = new Set<string>();
const pendingQueues = new Map<string, QueuedAgentTask[]>();
const suspendedUsersMemory = new Map<string, number>();
const suspensionNoticeCooldowns = new Map<string, number>();

// explicit permission requirements for moderation and admin commands that may also check permissions inside execute()
export const MODERATED_COMMAND_PERMISSIONS: Readonly<Record<string, readonly bigint[] | undefined>> = {
  ban: [PermissionFlagsBits.BanMembers, PermissionFlagsBits.Administrator],
  tempban: [PermissionFlagsBits.BanMembers, PermissionFlagsBits.Administrator],
  unban: [PermissionFlagsBits.BanMembers, PermissionFlagsBits.Administrator],
  kick: [PermissionFlagsBits.KickMembers, PermissionFlagsBits.Administrator],
  timeout: [PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.Administrator],
  untimeout: [PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.Administrator],
  warn: [PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.Administrator],
  mod: [PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.Administrator],
  clear: [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.Administrator],
  purgeuser: [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.Administrator],
  userclear: [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.Administrator],
  lock: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.Administrator],
  unlock: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.Administrator],
  channel: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.Administrator],
  roleall: [PermissionFlagsBits.ManageRoles, PermissionFlagsBits.Administrator],
  automod: [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.Administrator],
  antiraid: [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.Administrator],
};

export interface ReplyPayload {
  content?: string;
  embeds?: ReturnType<typeof createPlainEmbed>[];
  components?: unknown[];
  flags?: number;
  ephemeral?: boolean;
}

export interface AgentMentionsHandle {
  users?: Collection<string, User> | Map<string, User>;
  members?: Collection<string, GuildMember> | Map<string, GuildMember>;
  channels?: Collection<string, Channel> | Map<string, Channel>;
  roles?: Collection<string, Role> | Map<string, Role>;
}

export interface AgentContext {
  id: string;
  user: User;
  member: GuildMember | null;
  guild: Guild | null;
  channel: TextBasedChannel | null;
  mentions?: AgentMentionsHandle;
  sourceMessage?: Message;
  sourceInteraction?: ChatInputCommandInteraction;
  sendTyping?: () => Promise<void>;
  reply: (payload: ReplyPayload | string) => Promise<Message | null>;
  editReply: (payload: ReplyPayload | string) => Promise<Message | null>;
  followUp: (payload: ReplyPayload | string) => Promise<Message | null>;
}

export interface AgentExecutionOptions {
  interpretOptions?: InterpretOptions;
}

export interface AgentExecutionSummary {
  handled: boolean;
  interpretResult: InterpretResult;
  executedCommands: string[];
  deniedCommands: string[];
  failedCommands: string[];
}

export interface ResolvedExecutable {
  kind: 'prefix' | 'slash';
  name: string;
  subcommand: string | null;
  subcommandGroup: string | null;
  prefixCommand?: PrefixCommandEntry;
  slashCommand?: SlashCommandEntry;
  autocorrected: boolean;
}

export interface FakeInteractionOptionsAdapter {
  getSubcommand: (required?: boolean) => string | null;
  getSubcommandGroup: (required?: boolean) => string | null;
  getString: (name: string, required?: boolean) => string | null;
  getBoolean: (name: string, required?: boolean) => boolean | null;
  getInteger: (name: string, required?: boolean) => number | null;
  getNumber: (name: string, required?: boolean) => number | null;
  getUser: (name: string, required?: boolean) => User | null;
  getMember: (name: string) => GuildMember | null;
  getChannel: (name: string, required?: boolean) => Channel | null;
  getRole: (name: string, required?: boolean) => Role | null;
  getMentionable: (name: string, required?: boolean) => User | GuildMember | Role | null;
}

export interface FakeInteraction {
  id: string;
  commandName: string;
  user: User;
  member: GuildMember | null;
  guild: Guild | null;
  guildId: string | null;
  channel: TextBasedChannel | null;
  channelId: string | null;
  client: ExtendedClient;
  memberPermissions: PermissionsBitField | null;
  readonly deferred: boolean;
  readonly replied: boolean;
  options: FakeInteractionOptionsAdapter;
  isChatInputCommand: () => boolean;
  isCommand: () => boolean;
  isButton: () => boolean;
  isRepliable: () => boolean;
  deferReply: (opts?: { ephemeral?: boolean; flags?: number }) => Promise<void>;
  reply: (data: ReplyPayload | string) => Promise<Message | null>;
  editReply: (data: ReplyPayload | string) => Promise<Message | null>;
  deleteReply: () => Promise<void>;
  followUp: (data: ReplyPayload | string) => Promise<Message | null>;
  fetchReply: () => Promise<Message | null>;
}

interface RawOptionDef {
  name: string;
  type: ApplicationCommandOptionType;
  options?: RawOptionDef[];
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getDiscordErrorCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

function isBenignDiscordCode(code: number | undefined): boolean {
  return code === 10008 || code === 10062 || code === 50001 || code === 50007 || code === 50013;
}

function normalizePayload(data: ReplyPayload | string): ReplyPayload {
  if (typeof data === 'string') {
    return { content: data };
  }
  const cloned: ReplyPayload = { ...data };
  delete cloned.ephemeral;
  delete cloned.flags;
  return cloned;
}

// extracts a snowflake id from <@123>, <@!123>, <#123>, <@&123>, or raw 17-20 digit strings
function extractSnowflakeId(raw: string): string | null {
  const mentionMatch = /^<(?:@!?|#|@&)(\d{17,20})>$/.exec(raw.trim());
  if (mentionMatch?.[1] !== undefined) {
    return mentionMatch[1];
  }
  const rawMatch = /^(\d{17,20})$/.exec(raw.trim());
  if (rawMatch?.[1] !== undefined) {
    return rawMatch[1];
  }
  return null;
}

// checks whether an object already resembles a discord.js User instance
function isUserLike(value: unknown): value is User {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.username === 'string';
}

function isChannelLike(value: unknown): value is Channel {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.isTextBased === 'function';
}

function isRoleLike(value: unknown): value is Role {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.name === 'string' &&
    typeof record.position === 'number'
  );
}

// synchronously resolves a User from mentions, guild members, or client user cache
function resolveUserSync(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    client?: ExtendedClient;
    mentions?: AgentMentionsHandle;
  },
): User | null {
  if (isUserLike(rawValue)) {
    return rawValue;
  }
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    return null;
  }

  const trimmed = rawValue.trim();
  const id = extractSnowflakeId(trimmed);
  const botId = context.client?.user?.id;

  if (id !== null) {
    const mentioned = context.mentions?.users?.get(id);
    if (mentioned !== undefined) return mentioned;

    const partialClient: Partial<ExtendedClient> | undefined = context.client;
    const cachedUser = partialClient?.users?.cache.get(id);
    if (cachedUser !== undefined) return cachedUser;

    const partialGuild: Partial<Guild> | undefined = context.guild ?? undefined;
    const cachedMember = partialGuild?.members?.cache.get(id);
    if (cachedMember !== undefined) return cachedMember.user;

    return null;
  }

  const normalizedName = trimmed.replace(/^@/, '').toLowerCase();
  if (context.mentions?.users !== undefined) {
    for (const user of context.mentions.users.values()) {
      if (user.id === botId) continue;
      if (
        user.username.toLowerCase() === normalizedName ||
        user.tag.toLowerCase() === normalizedName ||
        user.displayName.toLowerCase() === normalizedName
      ) {
        return user;
      }
    }
  }

  const partialClient: Partial<ExtendedClient> | undefined = context.client;
  if (partialClient?.users !== undefined) {
    for (const user of partialClient.users.cache.values()) {
      if (
        user.username.toLowerCase() === normalizedName ||
        user.tag.toLowerCase() === normalizedName
      ) {
        return user;
      }
    }
  }

  return null;
}

// asynchronously resolves a User from mentions, cache, or client.users.fetch(id)
export async function resolveUserOption(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    client?: ExtendedClient;
    mentions?: AgentMentionsHandle;
  },
): Promise<User | null> {
  const syncResult = resolveUserSync(rawValue, context);
  if (syncResult !== null) {
    return syncResult;
  }

  if (typeof rawValue !== 'string') {
    return null;
  }

  const id = extractSnowflakeId(rawValue);
  const partialClient: Partial<ExtendedClient> | undefined = context.client;
  if (id === null || partialClient?.users === undefined) {
    return null;
  }

  try {
    return await partialClient.users.fetch(id);
  } catch (error: unknown) {
    logger.warn(`[AIAgent] failed to fetch user "${id}": ${formatErrorMessage(error)}`);
    return null;
  }
}

function resolveChannelSync(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    mentions?: AgentMentionsHandle;
  },
): Channel | null {
  if (isChannelLike(rawValue)) {
    return rawValue;
  }
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    return null;
  }

  const id = extractSnowflakeId(rawValue);
  const partialGuild: Partial<Guild> | undefined = context.guild ?? undefined;
  if (id !== null) {
    const mentioned = context.mentions?.channels?.get(id);
    if (mentioned !== undefined) return mentioned;

    const cached = partialGuild?.channels?.cache.get(id);
    if (cached !== undefined) return cached;
  }

  const cleanName = rawValue.trim().replace(/^#/, '').toLowerCase();
  if (partialGuild?.channels !== undefined) {
    for (const ch of partialGuild.channels.cache.values()) {
      if ('name' in ch && typeof ch.name === 'string' && ch.name.toLowerCase() === cleanName) {
        return ch;
      }
    }
  }
  return null;
}

async function resolveChannelOption(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    mentions?: AgentMentionsHandle;
  },
): Promise<Channel | null> {
  const syncResult = resolveChannelSync(rawValue, context);
  if (syncResult !== null) {
    return syncResult;
  }
  if (typeof rawValue !== 'string') {
    return null;
  }
  const id = extractSnowflakeId(rawValue);
  const partialGuild: Partial<Guild> | undefined = context.guild ?? undefined;
  if (id === null || partialGuild?.channels === undefined) {
    return null;
  }
  try {
    return await partialGuild.channels.fetch(id);
  } catch (error: unknown) {
    logger.warn(`[AIAgent] failed to fetch channel "${id}": ${formatErrorMessage(error)}`);
    return null;
  }
}

function resolveRoleSync(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    mentions?: AgentMentionsHandle;
  },
): Role | null {
  if (isRoleLike(rawValue)) {
    return rawValue;
  }
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    return null;
  }
  const id = extractSnowflakeId(rawValue);
  const partialGuild: Partial<Guild> | undefined = context.guild ?? undefined;
  if (id !== null) {
    const mentioned = context.mentions?.roles?.get(id);
    if (mentioned !== undefined) return mentioned;

    const cached = partialGuild?.roles?.cache.get(id);
    if (cached !== undefined) return cached;
  }
  const cleanName = rawValue.trim().replace(/^@/, '').toLowerCase();
  if (partialGuild?.roles !== undefined) {
    for (const role of partialGuild.roles.cache.values()) {
      if (role.name.toLowerCase() === cleanName) {
        return role;
      }
    }
  }
  return null;
}

async function resolveRoleOption(
  rawValue: unknown,
  context: {
    guild?: Guild | null;
    mentions?: AgentMentionsHandle;
  },
): Promise<Role | null> {
  const syncResult = resolveRoleSync(rawValue, context);
  if (syncResult !== null) {
    return syncResult;
  }
  if (typeof rawValue !== 'string') {
    return null;
  }
  const id = extractSnowflakeId(rawValue);
  const partialGuild: Partial<Guild> | undefined = context.guild ?? undefined;
  if (id === null || partialGuild?.roles === undefined) {
    return null;
  }
  try {
    return await partialGuild.roles.fetch(id);
  } catch (error: unknown) {
    logger.warn(`[AIAgent] failed to fetch role "${id}": ${formatErrorMessage(error)}`);
    return null;
  }
}

// builds a discord-compatible fake interaction for executing slash commands from natural language
export function createFakeInteraction(
  source: AgentContext | Message,
  client: ExtendedClient,
  subcommand: string | null,
  optionsMap: Record<string, unknown> = {},
  subcommandGroup: string | null = null,
  commandName = '',
): FakeInteraction {
  const isContextObj = 'reply' in source && 'user' in source && !('author' in source);
  const ctx: AgentContext = isContextObj
    ? source
    : createMessageAgentContext(source);

  let replyMsg: Message | null = null;
  let deferred = false;
  let replied = false;

  const lookupContext = {
    guild: ctx.guild,
    client,
    mentions: ctx.mentions,
  };

  const optionsAdapter: FakeInteractionOptionsAdapter = {
    getSubcommand: (required?: boolean): string | null => {
      if (subcommand === null && required === true) {
        throw new Error('Missing required subcommand.');
      }
      return subcommand;
    },
    getSubcommandGroup: (required?: boolean): string | null => {
      if (subcommandGroup === null && required === true) {
        throw new Error('Missing required subcommand group.');
      }
      return subcommandGroup;
    },
    getString: (name: string, required?: boolean): string | null => {
      const val = optionsMap[name];
      if (val === undefined || val === null) {
        if (required === true) {
          throw new Error(`Missing required string option "${name}".`);
        }
        return null;
      }
      return typeof val === 'string'
        ? val
        : typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint'
          ? String(val)
          : null;
    },
    getBoolean: (name: string, required?: boolean): boolean | null => {
      const val = optionsMap[name];
      if (val === undefined || val === null) {
        if (required === true) {
          throw new Error(`Missing required boolean option "${name}".`);
        }
        return null;
      }
      if (typeof val === 'boolean') return val;
      if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (['true', 'on', 'yes', 'enable', 'enabled', '1'].includes(lower)) return true;
        if (['false', 'off', 'no', 'disable', 'disabled', '0'].includes(lower)) return false;
      }
      return Boolean(val);
    },
    getInteger: (name: string, required?: boolean): number | null => {
      const val = optionsMap[name];
      if (val === undefined || val === null) {
        if (required === true) {
          throw new Error(`Missing required integer option "${name}".`);
        }
        return null;
      }
      const parsed =
        typeof val === 'number'
          ? Math.trunc(val)
          : typeof val === 'string'
            ? Number.parseInt(val, 10)
            : Number.NaN;
      return Number.isNaN(parsed) ? null : parsed;
    },
    getNumber: (name: string, required?: boolean): number | null => {
      const val = optionsMap[name];
      if (val === undefined || val === null) {
        if (required === true) {
          throw new Error(`Missing required number option "${name}".`);
        }
        return null;
      }
      const parsed =
        typeof val === 'number'
          ? val
          : typeof val === 'string'
            ? Number.parseFloat(val)
            : Number.NaN;
      return Number.isNaN(parsed) ? null : parsed;
    },
    getUser: (name: string, required?: boolean): User | null => {
      const val = optionsMap[name];
      const user = resolveUserSync(val, lookupContext);
      if (user === null && required === true) {
        throw new Error(`Missing required user option "${name}".`);
      }
      return user;
    },
    getMember: (name: string): GuildMember | null => {
      const user = resolveUserSync(optionsMap[name], lookupContext);
      if (user === null || ctx.guild === null) {
        return null;
      }
      return ctx.guild.members.cache.get(user.id) ?? null;
    },
    getChannel: (name: string, required?: boolean): Channel | null => {
      const channel = resolveChannelSync(optionsMap[name], lookupContext);
      if (channel === null && required === true) {
        throw new Error(`Missing required channel option "${name}".`);
      }
      return channel;
    },
    getRole: (name: string, required?: boolean): Role | null => {
      const role = resolveRoleSync(optionsMap[name], lookupContext);
      if (role === null && required === true) {
        throw new Error(`Missing required role option "${name}".`);
      }
      return role;
    },
    getMentionable: (name: string, required?: boolean): User | GuildMember | Role | null => {
      const raw = optionsMap[name];
      const role = resolveRoleSync(raw, lookupContext);
      if (role !== null) return role;
      const user = resolveUserSync(raw, lookupContext);
      if (user !== null) return user;
      if (required === true) {
        throw new Error(`Missing required mentionable option "${name}".`);
      }
      return null;
    },
  };

  return {
    id: ctx.id,
    commandName,
    user: ctx.user,
    member: ctx.member,
    guild: ctx.guild,
    guildId: ctx.guild?.id ?? null,
    channel: ctx.channel,
    channelId: ctx.channel?.id ?? null,
    client,
    memberPermissions: ctx.member?.permissions ?? null,
    get deferred(): boolean {
      return deferred;
    },
    get replied(): boolean {
      return replied;
    },
    options: optionsAdapter,
    isChatInputCommand: () => true,
    isCommand: () => true,
    isButton: () => false,
    isRepliable: () => true,
    deferReply: async () => {
      deferred = true;
      if (ctx.sourceInteraction !== undefined) {
        return;
      }
      try {
        replyMsg = await ctx.reply({ content: 'Processing...' });
      } catch (error: unknown) {
        logger.warn(`[AIAgent] fakeInteraction.deferReply failed: ${formatErrorMessage(error)}`);
      }
    },
    reply: async (data: ReplyPayload | string) => {
      replied = true;
      const normalized = normalizePayload(data);
      if (replyMsg !== null) {
        try {
          return await replyMsg.edit(normalized as unknown as MessageEditOptions);
        } catch (error: unknown) {
          logger.warn(`[AIAgent] fakeInteraction.reply edit failed: ${formatErrorMessage(error)}`);
        }
      }
      replyMsg = await ctx.reply(normalized);
      return replyMsg;
    },
    editReply: async (data: ReplyPayload | string) => {
      replied = true;
      const normalized = normalizePayload(data);
      if (replyMsg !== null) {
        try {
          return await replyMsg.edit(normalized as unknown as MessageEditOptions);
        } catch (error: unknown) {
          logger.warn(`[AIAgent] fakeInteraction.editReply edit failed: ${formatErrorMessage(error)}`);
        }
      }
      replyMsg = await ctx.editReply(normalized);
      return replyMsg;
    },
    deleteReply: async () => {
      if (replyMsg === null) return;
      try {
        await replyMsg.delete();
      } catch (error: unknown) {
        const code = getDiscordErrorCode(error);
        if (!isBenignDiscordCode(code)) {
          logger.error(`[AIAgent] fakeInteraction.deleteReply failed: ${formatErrorMessage(error)}`);
        } else {
          logger.warn(`[AIAgent] fakeInteraction.deleteReply skipped (${String(code)}): ${formatErrorMessage(error)}`);
        }
      }
    },
    followUp: async (data: ReplyPayload | string) => {
      return ctx.followUp(normalizePayload(data));
    },
    fetchReply: () => Promise.resolve(replyMsg),
  };
}

// converts user display names/usernames in string arguments into <@id> mentions when unambiguous
function resolveUserMentionsInArg(argStr: string, context: AgentContext, client: ExtendedClient): string {
  const mentionedUsers = context.mentions?.users;
  if (mentionedUsers === undefined || mentionedUsers.size === 0) {
    return argStr;
  }

  let updated = argStr;
  const botId = client.user?.id;
  for (const [id, user] of mentionedUsers.entries()) {
    if (id === botId) continue;
    const candidates = [user.username, user.tag, user.displayName].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    for (const pattern of candidates) {
      if (updated.toLowerCase().includes(pattern.toLowerCase())) {
        const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        updated = updated.replace(new RegExp(escaped, 'gi'), `<@${id}>`);
      }
    }
  }
  return updated;
}

function autocorrectPrefixArgs(
  commandName: string,
  args: string[],
  context: AgentContext,
  client: ExtendedClient,
): string[] {
  const corrected = [...args];
  const botId = client.user?.id;
  const mentionedUsers = context.mentions?.users !== undefined
    ? [...context.mentions.users.values()].filter((user) => user.id !== botId)
    : [];

  const needsUserFirst = new Set([
    'ban',
    'kick',
    'timeout',
    'untimeout',
    'warn',
    'purgeuser',
    'pay',
    'wife',
    'avatar',
    'ship',
    'whois',
    'tempban',
  ]);

  if (needsUserFirst.has(commandName) && corrected.length > 0) {
    const firstArg = corrected[0] ?? '';
    if (!/^<@!?\d+>$/.test(firstArg) && mentionedUsers.length > 0) {
      const normalized = firstArg.toLowerCase().replace(/^@/, '');
      const matched = mentionedUsers.find(
        (user) =>
          user.username.toLowerCase() === normalized ||
          user.tag.toLowerCase() === normalized ||
          user.displayName.toLowerCase() === normalized,
      );
      if (matched !== undefined) {
        corrected[0] = `<@${matched.id}>`;
      } else if (mentionedUsers.length === 1) {
        corrected[0] = `<@${mentionedUsers[0].id}>`;
      }
    }
  }

  const needsNumber = new Set(['clear', 'slots', 'cf']);
  if (needsNumber.has(commandName)) {
    for (let i = 0; i < corrected.length; i++) {
      const item = corrected[i];
      if (item.length === 0) continue;
      const numMatch = /\d+/.exec(item);
      if (numMatch?.[0] !== undefined && item !== numMatch[0]) {
        corrected[i] = numMatch[0];
      }
    }
  }

  if (commandName === 'timeout') {
    const unitMap: Record<string, string | undefined> = {
      s: 's',
      sec: 's',
      second: 's',
      seconds: 's',
      m: 'm',
      min: 'm',
      minute: 'm',
      minutes: 'm',
      h: 'h',
      hr: 'h',
      hour: 'h',
      hours: 'h',
      d: 'd',
      day: 'd',
      days: 'd',
    };
    for (let i = 0; i < corrected.length; i++) {
      const item = corrected[i];
      if (item.length === 0) continue;
      const durMatch = /^(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hr|hours?|d|day|days?)$/i.exec(
        item,
      );
      if (durMatch !== null) {
        const unit = unitMap[durMatch[2].toLowerCase()] ?? 'm';
        corrected[i] = `${durMatch[1]}${unit}`;
      }
    }
  }

  return corrected;
}

// extracts option definitions from slash command metadata (including subcommand groups) and maps positional args
async function buildSlashOptionsMap(
  command: SlashCommandEntry,
  resolvedName: string,
  subcommand: string | null,
  subcommandGroup: string | null,
  args: string[],
  context: AgentContext,
  client: ExtendedClient,
): Promise<Record<string, unknown>> {
  const optionsMap: Record<string, unknown> = {};

  if (resolvedName === 'music') {
    if (subcommand === 'play') {
      optionsMap.query = args.length > 0 ? args.join(' ') : null;
      optionsMap.source = null;
    } else if (subcommand === 'loop') {
      optionsMap.mode = args[0] ?? null;
    }
    return optionsMap;
  }

  if (resolvedName === 'antiraid' && subcommand === 'toggle') {
    const val = (args[0] ?? '').toLowerCase();
    optionsMap.enabled = ['true', 'on', 'enable', 'yes'].includes(val);
    return optionsMap;
  }

  const rawData =
    typeof command.data.toJSON === 'function'
      ? command.data.toJSON()
      : (command.data as Record<string, unknown>);
  const rawOptions = Array.isArray(rawData.options)
    ? (rawData.options as RawOptionDef[])
    : [];

  let optionDefs: RawOptionDef[] = [];

  if (subcommandGroup !== null && subcommand !== null) {
    const groupDef = rawOptions.find(
      (opt) => opt.type === ApplicationCommandOptionType.SubcommandGroup && opt.name === subcommandGroup,
    );
    const subDef = groupDef?.options?.find(
      (opt) => opt.type === ApplicationCommandOptionType.Subcommand && opt.name === subcommand,
    );
    if (subDef?.options !== undefined) {
      optionDefs = subDef.options;
    }
  } else if (subcommand !== null) {
    const subDef = rawOptions.find(
      (opt) => opt.type === ApplicationCommandOptionType.Subcommand && opt.name === subcommand,
    );
    if (subDef?.options !== undefined) {
      optionDefs = subDef.options;
    }
  } else {
    optionDefs = rawOptions.filter(
      (opt) =>
        opt.type !== ApplicationCommandOptionType.Subcommand &&
        opt.type !== ApplicationCommandOptionType.SubcommandGroup,
    );
  }

  const lookupContext = {
    guild: context.guild,
    client,
    mentions: context.mentions,
  };

  for (let i = 0; i < optionDefs.length && i < args.length; i++) {
    const opt = optionDefs[i];
    const rawVal = args[i];
    if (rawVal.length === 0) continue;

    switch (opt.type) {
      case ApplicationCommandOptionType.Integer: {
        optionsMap[opt.name] = Number.parseInt(rawVal, 10);
        break;
      }
      case ApplicationCommandOptionType.Number: {
        optionsMap[opt.name] = Number.parseFloat(rawVal);
        break;
      }
      case ApplicationCommandOptionType.Boolean: {
        const lower = rawVal.trim().toLowerCase();
        optionsMap[opt.name] = ['true', 'on', 'yes', 'enable', 'enabled', '1'].includes(lower);
        break;
      }
      case ApplicationCommandOptionType.User: {
        const resolvedUser = await resolveUserOption(rawVal, lookupContext);
        optionsMap[opt.name] = resolvedUser ?? rawVal;
        break;
      }
      case ApplicationCommandOptionType.Channel: {
        const resolvedChannel = await resolveChannelOption(rawVal, lookupContext);
        optionsMap[opt.name] = resolvedChannel ?? rawVal;
        break;
      }
      case ApplicationCommandOptionType.Role: {
        const resolvedRole = await resolveRoleOption(rawVal, lookupContext);
        optionsMap[opt.name] = resolvedRole ?? rawVal;
        break;
      }
      case ApplicationCommandOptionType.Mentionable: {
        const resolvedRole = await resolveRoleOption(rawVal, lookupContext);
        if (resolvedRole !== null) {
          optionsMap[opt.name] = resolvedRole;
        } else {
          const resolvedUser = await resolveUserOption(rawVal, lookupContext);
          optionsMap[opt.name] = resolvedUser ?? rawVal;
        }
        break;
      }
      default: {
        if (i === optionDefs.length - 1 && args.length > optionDefs.length) {
          optionsMap[opt.name] = args.slice(i).join(' ');
        } else {
          optionsMap[opt.name] = rawVal;
        }
        break;
      }
    }
  }

  return optionsMap;
}

// resolves an action command identifier to a concrete prefix or slash command in client collections
export function resolveCommandTarget(
  rawCommandName: string,
  client: ExtendedClient,
  catalog: CommandCatalogEntry[],
): ResolvedExecutable | null {
  const inputLower = rawCommandName.trim().toLowerCase();
  if (inputLower.length === 0) {
    return null;
  }

  // map interactive panel controls to their underlying slash or prefix panel handlers
  if (inputLower === 'automod:panel' || inputLower === 'antiraid:panel') {
    const [baseName = '', subName = ''] = inputLower.split(':');
    const slashCmd = client.slashCommands.get(baseName);
    if (slashCmd !== undefined) {
      return {
        kind: 'slash',
        name: baseName,
        subcommand: subName,
        subcommandGroup: null,
        slashCommand: slashCmd,
        autocorrected: false,
      };
    }
    const prefixCmd = client.prefixCommands.get(baseName);
    if (prefixCmd !== undefined) {
      return {
        kind: 'prefix',
        name: baseName,
        subcommand: subName,
        subcommandGroup: null,
        prefixCommand: prefixCmd,
        autocorrected: false,
      };
    }
    return null;
  }

  // explicit slash:<command>(:<group>)?:<subcommand> syntax
  if (inputLower.startsWith('slash:')) {
    const parts = inputLower.split(':').filter((part) => part.length > 0);
    const cmdName = parts[1] ?? '';
    if (cmdName.length > 0) {
      const slashCmd = client.slashCommands.get(cmdName);
      if (slashCmd !== undefined) {
        if (parts.length >= 4) {
          return {
            kind: 'slash',
            name: cmdName,
            subcommandGroup: parts[2] ?? null,
            subcommand: parts[3] ?? null,
            slashCommand: slashCmd,
            autocorrected: false,
          };
        }
        return {
          kind: 'slash',
          name: cmdName,
          subcommandGroup: null,
          subcommand: parts[2] ?? null,
          slashCommand: slashCmd,
          autocorrected: false,
        };
      }
    }
  }

  // exact prefix command match (including aliases)
  const exactPrefix = client.prefixCommands.get(inputLower);
  if (exactPrefix !== undefined) {
    return {
      kind: 'prefix',
      name: exactPrefix.name.toLowerCase(),
      subcommand: null,
      subcommandGroup: null,
      prefixCommand: exactPrefix,
      autocorrected: false,
    };
  }

  // exact slash command match
  const exactSlash = client.slashCommands.get(inputLower);
  if (exactSlash !== undefined) {
    return {
      kind: 'slash',
      name: inputLower,
      subcommand: null,
      subcommandGroup: null,
      slashCommand: exactSlash,
      autocorrected: false,
    };
  }

  // fuzzy catalog match fallback
  const fuzzy = fuzzyMatchCommand(inputLower, catalog);
  if (fuzzy === null) {
    return null;
  }

  if (fuzzy.entry.kind === 'prefix') {
    const prefixCmd = client.prefixCommands.get(fuzzy.entry.name);
    if (prefixCmd !== undefined) {
      return {
        kind: 'prefix',
        name: prefixCmd.name.toLowerCase(),
        subcommand: null,
        subcommandGroup: null,
        prefixCommand: prefixCmd,
        autocorrected: fuzzy.entry.name !== inputLower,
      };
    }
  } else {
    const slashCmd = client.slashCommands.get(fuzzy.entry.name);
    if (slashCmd !== undefined) {
      return {
        kind: 'slash',
        name: fuzzy.entry.name,
        subcommand: fuzzy.entry.subcommand ?? null,
        subcommandGroup: fuzzy.entry.subcommandGroup ?? null,
        slashCommand: slashCmd,
        autocorrected: fuzzy.entry.id !== inputLower,
      };
    }
    const prefixFallback = client.prefixCommands.get(fuzzy.entry.name);
    if (prefixFallback !== undefined) {
      return {
        kind: 'prefix',
        name: prefixFallback.name.toLowerCase(),
        subcommand: fuzzy.entry.subcommand ?? null,
        subcommandGroup: null,
        prefixCommand: prefixFallback,
        autocorrected: true,
      };
    }
  }

  return null;
}

function memberHasPermission(
  member: GuildMember | null,
  guild: Guild | null,
  userId: string,
  perm: PermissionResolvable,
): boolean {
  if (guild !== null && typeof guild.ownerId === 'string' && guild.ownerId.length > 0 && guild.ownerId === userId) {
    return true;
  }
  if (member === null) {
    return false;
  }
  const perms = member.permissions as unknown as {
    has?: (permission: PermissionResolvable, checkAdmin?: boolean) => boolean;
  } | null;
  if (perms === null || typeof perms.has !== 'function') {
    return false;
  }
  if (perms.has(PermissionFlagsBits.Administrator, true)) {
    return true;
  }
  return perms.has(perm, true);
}

// enforces owner-only isolation, declared command permissions, and moderation permission mappings prior to execution
export function validateCommandPermissions(
  rawCommandName: string,
  resolved: ResolvedExecutable | null,
  context: { user: User; member: GuildMember | null; guild: Guild | null },
): { allowed: boolean; reason?: string } {
  const ownerId = (process.env.OWNER_ID ?? '').trim();
  const normalizedRaw = rawCommandName.trim().toLowerCase().replace(/^slash:/, '').split(':')[0] ?? '';
  const resolvedName = resolved?.name.toLowerCase() ?? normalizedRaw;

  // 1. reject operator/owner-only commands unless userId === process.env.OWNER_ID
  if (
    isOperatorOnlyCommandName(normalizedRaw) ||
    isOperatorOnlyCommandName(resolvedName) ||
    (resolved?.prefixCommand !== undefined &&
      isOperatorOnlyCommandName(resolved.prefixCommand.name, resolved.prefixCommand.aliases))
  ) {
    if (ownerId.length === 0 || context.user.id !== ownerId) {
      return {
        allowed: false,
        reason: `Command "${resolvedName}" is restricted to the bot owner.`,
      };
    }
  }

  if (resolved === null) {
    return { allowed: true };
  }

  // 2. enforce declared command.permissions (prefix) and command.data.default_member_permissions (slash)
  if (resolved.kind === 'prefix' && resolved.prefixCommand?.permissions !== undefined) {
    const required = resolved.prefixCommand.permissions;
    const permList: PermissionResolvable[] = Array.isArray(required)
      ? (required as PermissionResolvable[])
      : [required];
    for (const perm of permList) {
      if (!memberHasPermission(context.member, context.guild, context.user.id, perm)) {
        return {
          allowed: false,
          reason: `You lack the required server permission to run "${resolved.name}".`,
        };
      }
    }
  }

  if (resolved.kind === 'slash' && resolved.slashCommand !== undefined) {
    const rawData =
      typeof resolved.slashCommand.data.toJSON === 'function'
        ? resolved.slashCommand.data.toJSON()
        : (resolved.slashCommand.data as Record<string, unknown>);
    const defaultPerms =
      rawData.default_member_permissions ?? resolved.slashCommand.data.default_member_permissions;
    if (defaultPerms !== undefined && defaultPerms !== null) {
      try {
        const permBits = BigInt(defaultPerms as string | number | bigint);
        if (permBits !== 0n && !memberHasPermission(context.member, context.guild, context.user.id, permBits)) {
          return {
            allowed: false,
            reason: `You lack the required server permission to run "/${resolved.name}".`,
          };
        }
      } catch (error: unknown) {
        logger.warn(
          `[AIAgent] invalid default_member_permissions on "${resolved.name}": ${formatErrorMessage(error)}`,
        );
      }
    }
  }

  // 3. enforce explicit mapped permissions for moderation/admin commands before invoking execute()
  const mappedPerms: readonly bigint[] | undefined = MODERATED_COMMAND_PERMISSIONS[resolvedName];
  if (mappedPerms !== undefined && mappedPerms.length > 0) {
    const hasAnyMapped = mappedPerms.some((perm) =>
      memberHasPermission(context.member, context.guild, context.user.id, perm),
    );
    if (!hasAnyMapped) {
      return {
        allowed: false,
        reason: `You lack the required moderation/admin permission to run "${resolved.name}".`,
      };
    }
  }

  return { allowed: true };
}

function createMessageAgentContext(message: Message): AgentContext {
  let primaryReply: Message | null = null;
  const channel = message.channel as TextBasedChannel & {
    send?: (opts: MessageCreateOptions | string) => Promise<Message>;
    sendTyping?: () => Promise<void>;
  };

  const sendToChannel = async (payload: ReplyPayload | string): Promise<Message | null> => {
    if (typeof channel.send !== 'function') return null;
    try {
      const normalized = normalizePayload(payload);
      return await channel.send(normalized as unknown as MessageCreateOptions);
    } catch (error: unknown) {
      logger.warn(`[AIAgent] channel.send failed: ${formatErrorMessage(error)}`);
      return null;
    }
  };

  return {
    id: message.id,
    user: message.author,
    member: message.member,
    guild: message.guild,
    channel: message.channel,
    mentions: {
      users: message.mentions.users,
      members: message.mentions.members ?? undefined,
      channels: message.mentions.channels,
      roles: message.mentions.roles,
    },
    sourceMessage: message,
    sendTyping: async () => {
      if (typeof channel.sendTyping === 'function') {
        try {
          await channel.sendTyping();
        } catch (error: unknown) {
          logger.warn(`[AIAgent] sendTyping failed: ${formatErrorMessage(error)}`);
        }
      }
    },
    reply: async (payload: ReplyPayload | string): Promise<Message | null> => {
      try {
        const normalized = normalizePayload(payload);
        primaryReply = await message.reply(normalized as unknown as MessageCreateOptions);
        return primaryReply;
      } catch (error: unknown) {
        logger.warn(`[AIAgent] message.reply failed, falling back to channel.send: ${formatErrorMessage(error)}`);
        return sendToChannel(payload);
      }
    },
    editReply: async (payload: ReplyPayload | string): Promise<Message | null> => {
      const normalized = normalizePayload(payload);
      if (primaryReply !== null) {
        try {
          return await primaryReply.edit(normalized as unknown as MessageEditOptions);
        } catch (error: unknown) {
          logger.warn(`[AIAgent] primaryReply.edit failed: ${formatErrorMessage(error)}`);
        }
      }
      return sendToChannel(normalized);
    },
    followUp: sendToChannel,
  };
}

function createInteractionAgentContext(interaction: ChatInputCommandInteraction): AgentContext {
  let usedInitialResponse = interaction.replied;

  const sendResponse = async (payload: ReplyPayload | string): Promise<Message | null> => {
    const normalized = normalizePayload(payload);
    try {
      if (!interaction.deferred && !interaction.replied && !usedInitialResponse) {
        usedInitialResponse = true;
        await interaction.reply({
          content: normalized.content,
          embeds: normalized.embeds,
        });
        return null;
      }
      if (interaction.deferred && !usedInitialResponse) {
        usedInitialResponse = true;
        return await interaction.editReply({
          content: normalized.content,
          embeds: normalized.embeds,
        });
      }
      return await interaction.followUp({
        content: normalized.content,
        embeds: normalized.embeds,
      });
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (isBenignDiscordCode(code)) {
        logger.warn(`[AIAgent] interaction reply skipped (${String(code)}): ${formatErrorMessage(error)}`);
        return null;
      }
      logger.error(`[AIAgent] interaction reply failed: ${formatErrorMessage(error)}`);
      return null;
    }
  };

  return {
    id: interaction.id,
    user: interaction.user,
    member: interaction.member instanceof GuildMember ? interaction.member : null,
    guild: interaction.guild,
    channel: interaction.channel,
    sourceInteraction: interaction,
    reply: sendResponse,
    editReply: sendResponse,
    followUp: async (payload: ReplyPayload | string): Promise<Message | null> => {
      const normalized = normalizePayload(payload);
      try {
        return await interaction.followUp({
          content: normalized.content,
          embeds: normalized.embeds,
        });
      } catch (error: unknown) {
        logger.warn(`[AIAgent] interaction followUp failed: ${formatErrorMessage(error)}`);
        return null;
      }
    },
  };
}

function formatRemainingDuration(remainingMs: number): string {
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) {
    return `${String(hours)}h ${String(minutes)}m`;
  }
  if (hours > 0) {
    return `${String(hours)}h`;
  }
  return `${String(minutes)}m`;
}

// checks redis first then in-memory fallback for an active 24h ai spam suspension
async function getUserSuspensionExpiry(userId: string): Promise<number | null> {
  const now = Date.now();
  const memExpiry = suspendedUsersMemory.get(userId);
  if (memExpiry !== undefined) {
    if (now < memExpiry) {
      return memExpiry;
    }
    suspendedUsersMemory.delete(userId);
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(`${AI_SUSPEND_KEY_PREFIX}${userId}`);
      if (raw !== null) {
        const parsedExpiry = Number(raw);
        if (Number.isFinite(parsedExpiry) && now < parsedExpiry) {
          suspendedUsersMemory.set(userId, parsedExpiry);
          return parsedExpiry;
        }
      }
    } catch (error: unknown) {
      logger.warn(`[AIAgent] redis suspension lookup failed for ${userId}: ${formatErrorMessage(error)}`);
    }
  }

  return null;
}

// suspends a user's ai interpreter access for 24 hours in redis and memory
async function suspendUserForDay(userId: string): Promise<number> {
  const expiresAt = Date.now() + SUSPEND_DURATION_MS;
  suspendedUsersMemory.set(userId, expiresAt);

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      await redis.set(
        `${AI_SUSPEND_KEY_PREFIX}${userId}`,
        String(expiresAt),
        SUSPEND_DURATION_SECONDS,
      );
    } catch (error: unknown) {
      logger.warn(`[AIAgent] redis suspension write failed for ${userId}: ${formatErrorMessage(error)}`);
    }
  }

  return expiresAt;
}

function shouldSendSuspensionNotice(userId: string): boolean {
  const now = Date.now();
  const nextAllowedAt = suspensionNoticeCooldowns.get(userId);
  if (nextAllowedAt !== undefined && now < nextAllowedAt) {
    return false;
  }
  suspensionNoticeCooldowns.set(userId, now + SUSPENSION_NOTICE_COOLDOWN_MS);
  return true;
}

// clears per-user lock, pending queue, and suspension state for deterministic unit tests
export function resetAgentGuardStateForTesting(): void {
  activeUsers.clear();
  pendingQueues.clear();
  suspendedUsersMemory.clear();
  suspensionNoticeCooldowns.clear();
}

function buildEmptySummary(fallbackMessage: string): AgentExecutionSummary {
  return {
    handled: true,
    interpretResult: {
      ok: false,
      modelUsed: null,
      usedFallbackModel: false,
      actions: [],
      fallbackMessage,
    },
    executedCommands: [],
    deniedCommands: [],
    failedCommands: [],
  };
}

// shared interpretation, permission validation, and command execution pipeline used by Aero/<mention>, !ai, and /ai
export async function executeAgentRequest(
  context: AgentContext,
  requestText: string,
  client: ExtendedClient,
  options: AgentExecutionOptions = {},
): Promise<AgentExecutionSummary> {
  const trimmedRequest = requestText.trim();

  if (trimmedRequest.length === 0) {
    await context.reply({
      embeds: [
        createPlainEmbed({
          title: 'Aero Command Interpreter',
          description: 'Tell me what you need and I will run the matching command.',
        }),
      ],
    });
    return buildEmptySummary('Tell me what command or setting you need.');
  }

  const userId = context.user.id;
  const suspendedUntil = await getUserSuspensionExpiry(userId);
  if (suspendedUntil !== null) {
    if (shouldSendSuspensionNotice(userId)) {
      const remaining = formatRemainingDuration(suspendedUntil - Date.now());
      await context.reply({
        embeds: [
          createPlainEmbed({
            title: 'AI Access Suspended',
            description: `Your AI command access is suspended for spamming. Time remaining: ${remaining}.`,
          }),
        ],
      });
    }
    return buildEmptySummary('User AI access is suspended.');
  }

  // allow one active request at a time per user; queue up to MAX_QUEUED_PER_USER, and suspend for 24h if exceeded
  if (activeUsers.has(userId)) {
    const queue = pendingQueues.get(userId) ?? [];
    if (queue.length >= MAX_QUEUED_PER_USER) {
      await suspendUserForDay(userId);
      logger.warn(
        `[AIAgent] suspended user ${userId} for 24h due to spamming (${String(queue.length)} already queued)`,
      );
      suspensionNoticeCooldowns.set(userId, Date.now() + SUSPENSION_NOTICE_COOLDOWN_MS);

      // cancel any waiting queued tasks for this user without leaking unresolved promises
      pendingQueues.delete(userId);
      for (const queuedTask of queue) {
        queuedTask.resolve(buildEmptySummary('Cancelled due to 24-hour spam suspension.'));
      }

      await context.reply({
        embeds: [
          createPlainEmbed({
            title: 'AI Access Suspended',
            description:
              'You spammed too many requests while commands were already queued. Your AI command access has been suspended for 24 hours.',
          }),
        ],
      });
      return buildEmptySummary('Suspended for 24 hours due to request queue spam.');
    }

    return new Promise<AgentExecutionSummary>((resolve, reject) => {
      queue.push({
        context,
        requestText: trimmedRequest,
        client,
        options,
        resolve,
        reject,
      });
      pendingQueues.set(userId, queue);
    });
  }

  activeUsers.add(userId);
  try {
    const firstSummary = await runSingleAgentRequest(context, trimmedRequest, client, options);

    // drain queued requests sequentially one at a time while user remains unsuspended
    while (true) {
      const queue = pendingQueues.get(userId);
      if (queue === undefined || queue.length === 0) {
        pendingQueues.delete(userId);
        break;
      }

      const activeSuspension = await getUserSuspensionExpiry(userId);
      if (activeSuspension !== null) {
        pendingQueues.delete(userId);
        for (const remainingTask of queue) {
          remainingTask.resolve(buildEmptySummary('Cancelled due to 24-hour spam suspension.'));
        }
        break;
      }

      const nextTask = queue.shift();
      if (nextTask === undefined) {
        continue;
      }
      if (queue.length === 0) {
        pendingQueues.delete(userId);
      }

      try {
        const nextSummary = await runSingleAgentRequest(
          nextTask.context,
          nextTask.requestText,
          nextTask.client,
          nextTask.options,
        );
        nextTask.resolve(nextSummary);
      } catch (taskError: unknown) {
        nextTask.reject(taskError);
      }
    }

    return firstSummary;
  } finally {
    activeUsers.delete(userId);
  }
}

// executes a single interpreted command request without queue orchestration
async function runSingleAgentRequest(
  context: AgentContext,
  trimmedRequest: string,
  client: ExtendedClient,
  options: AgentExecutionOptions = {},
): Promise<AgentExecutionSummary> {

  // resolve full guild member when possible so permission checks always have fresh member roles
  let resolvedMember = context.member;
  if (resolvedMember === null && context.guild !== null) {
    try {
      resolvedMember = await context.guild.members.fetch(context.user.id);
    } catch (error: unknown) {
      logger.warn(
        `[AIAgent] failed to resolve guild member ${context.user.id}: ${formatErrorMessage(error)}`,
      );
    }
  }
  const activeContext: AgentContext = { ...context, member: resolvedMember };

  if (activeContext.sendTyping !== undefined) {
    await activeContext.sendTyping();
  }

  const catalog = buildCommandCatalog(client);
  const interpretResult = await interpretCommand(
    trimmedRequest,
    catalog,
    options.interpretOptions,
  );

  if (!interpretResult.ok || interpretResult.actions.length === 0) {
    await activeContext.reply({
      embeds: [
        createPlainEmbed({
          title: 'Command Interpreter',
          description:
            interpretResult.fallbackMessage ??
            'Unable to interpret that request. Try /help, /automod panel, or /antiraid panel.',
        }),
      ],
    });
    return {
      handled: true,
      interpretResult,
      executedCommands: [],
      deniedCommands: [],
      failedCommands: [],
    };
  }

  const actions: InterpretAction[] = interpretResult.actions;
  const firstAction = actions[0];
  if (
    actions.length === 1 &&
    firstAction.chat !== undefined &&
    firstAction.command === undefined
  ) {
    await activeContext.reply({
      embeds: [createPlainEmbed({ description: firstAction.chat })],
    });
    return {
      handled: true,
      interpretResult,
      executedCommands: [],
      deniedCommands: [],
      failedCommands: [],
    };
  }

  if (
    actions.length === 1 &&
    firstAction.error !== undefined &&
    firstAction.command === undefined
  ) {
    await activeContext.reply({
      embeds: [
        createPlainEmbed({
          title: 'Request Notice',
          description: firstAction.error,
        }),
      ],
    });
    return {
      handled: true,
      interpretResult,
      executedCommands: [],
      deniedCommands: [],
      failedCommands: [],
    };
  }

  const executedCommands: string[] = [];
  const deniedCommands: string[] = [];
  const failedCommands: string[] = [];
  const resultLines: string[] = [];

  for (const action of actions) {
    if (action.command === undefined || action.command.trim().length === 0) {
      continue;
    }

    const rawCmdName = action.command.trim();
    const resolved = resolveCommandTarget(rawCmdName, client, catalog);

    // enforce owner-only and server permissions even if command lookup fails or before execute()
    const permCheck = validateCommandPermissions(rawCmdName, resolved, {
      user: activeContext.user,
      member: activeContext.member,
      guild: activeContext.guild,
    });
    if (!permCheck.allowed) {
      const deniedLabel = resolved?.name ?? rawCmdName;
      deniedCommands.push(deniedLabel);
      resultLines.push(`Denied \`${deniedLabel}\`: ${permCheck.reason ?? 'Missing permissions.'}`);
      continue;
    }

    if (resolved === null) {
      failedCommands.push(rawCmdName);
      resultLines.push(`Not found: \`${rawCmdName}\``);
      continue;
    }

    const normalizedArgs = (action.args ?? []).map((arg) =>
      resolveUserMentionsInArg(arg, activeContext, client),
    );

    try {
      if (resolved.kind === 'slash' && resolved.slashCommand !== undefined) {
        const optionsMap = await buildSlashOptionsMap(
          resolved.slashCommand,
          resolved.name,
          resolved.subcommand,
          resolved.subcommandGroup,
          normalizedArgs,
          activeContext,
          client,
        );
        const fakeInteraction = createFakeInteraction(
          activeContext,
          client,
          resolved.subcommand,
          optionsMap,
          resolved.subcommandGroup,
          resolved.name,
        );
        await resolved.slashCommand.execute(
          fakeInteraction as unknown as ChatInputCommandInteraction,
          client,
        );
        const label =
          resolved.subcommand !== null ? `${resolved.name}:${resolved.subcommand}` : resolved.name;
        executedCommands.push(label);
        resultLines.push(`Executed \`${label}\``);
      } else if (resolved.kind === 'prefix' && resolved.prefixCommand !== undefined) {
        const finalArgs =
          resolved.subcommand !== null && normalizedArgs[0]?.toLowerCase() !== resolved.subcommand
            ? [resolved.subcommand, ...normalizedArgs]
            : autocorrectPrefixArgs(resolved.name, normalizedArgs, activeContext, client);

        let targetMessage: Message;
        if (activeContext.sourceMessage !== undefined) {
          const fakeMessage = Object.create(activeContext.sourceMessage) as Message;
          const prefixCacheMap = client.prefixCache as Map<string, string> | undefined;
          const guildPrefix =
            activeContext.guild !== null
              ? (prefixCacheMap?.get(activeContext.guild.id) ?? '!')
              : '!';
          fakeMessage.content = `${guildPrefix}${resolved.name} ${finalArgs.join(' ')}`.trim();

          const botId = client.user?.id;
          const sourceMentions = activeContext.sourceMessage.mentions as
            | Message['mentions']
            | undefined;
          if (sourceMentions !== undefined) {
            const cleanMentions = Object.create(sourceMentions) as Message['mentions'];
            const filteredUsers = new Collection(
              [...activeContext.sourceMessage.mentions.users.entries()].filter(
                ([id]) => id !== botId,
              ),
            );
            Object.defineProperty(cleanMentions, 'users', {
              value: filteredUsers,
              writable: true,
            });
            if (activeContext.sourceMessage.mentions.members !== null) {
              const filteredMembers = new Collection(
                [...activeContext.sourceMessage.mentions.members.entries()].filter(
                  ([id]) => id !== botId,
                ),
              );
              Object.defineProperty(cleanMentions, 'members', {
                value: filteredMembers,
                writable: true,
              });
            }
            Object.defineProperty(fakeMessage, 'mentions', {
              value: cleanMentions,
              writable: true,
            });
          }
          targetMessage = fakeMessage;
        } else {
          // synthesize a lightweight message wrapper when a prefix command is invoked from /ai
          const replyAdapter = (payload: MessageCreateOptions | string): Promise<Message | null> =>
            activeContext.reply(payload as unknown as ReplyPayload | string);
          targetMessage = {
            id: activeContext.id,
            author: activeContext.user,
            member: activeContext.member,
            guild: activeContext.guild,
            guildId: activeContext.guild?.id ?? null,
            channel: activeContext.channel,
            channelId: activeContext.channel?.id ?? '',
            client,
            content: `!${resolved.name} ${finalArgs.join(' ')}`.trim(),
            mentions: {
              users: new Collection<string, User>(),
              members: new Collection<string, GuildMember>(),
              channels: new Collection(),
              roles: new Collection(),
            },
            reply: replyAdapter,
            delete: async () => Promise.resolve(),
          } as unknown as Message;
        }

        await resolved.prefixCommand.execute(targetMessage, finalArgs, client);
        executedCommands.push(resolved.name);
        resultLines.push(`Executed \`${resolved.name}\``);
      }
    } catch (error: unknown) {
      const errMsg = formatErrorMessage(error);
      logger.error(`[AIAgent] command "${resolved.name}" execution failed: ${errMsg}`);
      failedCommands.push(resolved.name);
      resultLines.push(`Failed \`${resolved.name}\`: ${errMsg}`);
    }
  }

  // send a summary embed if commands were denied, failed, or multiple actions ran
  const commandActionsCount = actions.filter((action) => action.command !== undefined).length;
  if (
    deniedCommands.length > 0 ||
    failedCommands.length > 0 ||
    commandActionsCount > 1
  ) {
    const modelNote =
      interpretResult.modelUsed !== null
        ? `Model: ${interpretResult.modelUsed}${interpretResult.usedFallbackModel ? ' (fallback)' : ''}`
        : 'Resolver: local match';

    await activeContext.reply({
      embeds: [
        createPlainEmbed({
          title: 'Command Interpreter Summary',
          description: resultLines.join('\n'),
          footer: `${String(executedCommands.length)}/${String(commandActionsCount)} executed | ${modelNote}`,
        }),
      ],
    });
  }

  return {
    handled: true,
    interpretResult,
    executedCommands,
    deniedCommands,
    failedCommands,
  };
}

// extracts natural-language request when message starts with "aero" or mentions @Aero
function extractAgentRequestFromMessage(content: string, botUserId: string): string | null {
  const botMentionRegex = new RegExp(`<@!?${botUserId}>`);
  if (botMentionRegex.test(content)) {
    return content.replace(botMentionRegex, '').trim();
  }

  const aeroPrefixMatch = /^\s*aero(?:\s+|[:,]\s*|$)([\s\S]*)$/i.exec(content);
  if (aeroPrefixMatch !== null) {
    return (aeroPrefixMatch[1] ?? '').trim();
  }

  return null;
}

// entry point for "Aero <request>" and @Aero <request> messages in messageCreate.ts
export async function handleAgentMessage(
  message: Message,
  client: ExtendedClient,
  options: AgentExecutionOptions = {},
): Promise<boolean> {
  if (!message.inGuild() || client.user === null) {
    return false;
  }

  const userRequest = extractAgentRequestFromMessage(message.content, client.user.id);
  if (userRequest === null) {
    return false;
  }

  const context = createMessageAgentContext(message);

  if (userRequest.length === 0) {
    await context.reply({
      embeds: [
        createPlainEmbed({
          title: 'Aero Command Interpreter',
          description: 'Tell me what you need and I will run the matching command.',
        }),
      ],
    });
    return true;
  }

  try {
    await executeAgentRequest(context, userRequest, client, options);
  } catch (error: unknown) {
    logger.error(`[AIAgent] handleAgentMessage pipeline error: ${formatErrorMessage(error)}`);
    await context.reply({
      embeds: [
        createPlainEmbed({
          title: 'Command Interpreter Error',
          description: 'An unexpected error occurred while interpreting your request.',
        }),
      ],
    });
  }
  return true;
}

// entry point for !ai <request> prefix command
export async function handleAgentPrefixCommand(
  message: Message,
  requestText: string,
  client: ExtendedClient,
  options: AgentExecutionOptions = {},
): Promise<AgentExecutionSummary> {
  const context = createMessageAgentContext(message);
  return executeAgentRequest(context, requestText, client, options);
}

// entry point for /ai <request> slash command
export async function handleAgentInteraction(
  interaction: ChatInputCommandInteraction,
  client: ExtendedClient,
  options: AgentExecutionOptions = {},
): Promise<AgentExecutionSummary | null> {
  if (!interaction.inGuild()) {
    await interaction.reply({
      embeds: [
        createPlainEmbed({
          title: 'Server Required',
          description: 'The AI command interpreter can only be used inside a server.',
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply();
  }

  const requestText = interaction.options.getString('request', true);
  const context = createInteractionAgentContext(interaction);
  return executeAgentRequest(context, requestText, client, options);
}

export default {
  handleAgentMessage,
  handleAgentPrefixCommand,
  handleAgentInteraction,
  executeAgentRequest,
  createFakeInteraction,
  resolveCommandTarget,
  validateCommandPermissions,
};
