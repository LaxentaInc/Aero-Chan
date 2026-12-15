import {
  APIEmbedField,
  BaseMessageOptions,
  CategoryChannel,
  ChannelType,
  EmbedBuilder,
  Guild,
  Message,
  PermissionFlagsBits,
  TextChannel,
  User,
} from 'discord.js';
import { logger } from '../../utils/logger';
import { createPlainEmbed } from '../../utils/plainEmbed';
import { getClient } from '../../utils/CloudDB';
import { getRedisClient } from '../../utils/redisClient';

export interface LogEventTypeConfig {
  title: string;
  module: string;
}

export interface LogSubjectLike {
  id?: string;
  name?: string;
  username?: string;
  bot?: boolean;
  user?: {
    id?: string;
    username?: string;
    bot?: boolean;
  };
}

export interface LogEventData {
  description?: string;
  executor?: LogSubjectLike;
  target?: LogSubjectLike;
  fields?: APIEmbedField[];
  reason?: string;
}

interface QueuedLogEntry {
  eventType: string;
  data: LogEventData;
  timestamp: number;
}

type MessageComponents = NonNullable<BaseMessageOptions['components']>;

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getDiscordErrorCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

// registry of standardized event types without color bars or decorative emojis per r6
const EVENT_TYPES: Record<string, LogEventTypeConfig> = {
  CHANNEL_CREATE: { title: 'Channel Created', module: 'AntiNuke' },
  CHANNEL_DELETE: { title: 'Channel Deleted', module: 'AntiNuke' },
  CHANNEL_UPDATE: { title: 'Channel Updated', module: 'AntiNuke' },
  ROLE_CREATE: { title: 'Role Created', module: 'AntiNuke' },
  ROLE_DELETE: { title: 'Role Deleted', module: 'AntiNuke' },
  ROLE_UPDATE: { title: 'Role Updated', module: 'AntiNuke' },
  EMOJI_DELETE: { title: 'Emoji Deleted', module: 'AntiNuke' },
  STICKER_DELETE: { title: 'Sticker Deleted', module: 'AntiNuke' },
  WEBHOOK_CREATE: { title: 'Webhook Created', module: 'AntiNuke' },
  WEBHOOK_UPDATE: { title: 'Webhook Updated', module: 'AntiNuke' },

  DANGEROUS_ROLE_CREATE: { title: 'Dangerous Role Created', module: 'APA' },
  DANGEROUS_ROLE_UPDATE: { title: 'Dangerous Permissions Added', module: 'APA' },
  ROLE_NEUTRALIZED: { title: 'Role Neutralized', module: 'APA' },
  TRUSTED_USER_WARNING: { title: 'Trusted User Action', module: 'APA' },

  KICK_TRACKED: { title: 'Kick Tracked', module: 'AMA' },
  BAN_TRACKED: { title: 'Ban Tracked', module: 'AMA' },
  MASS_ACTION_DETECTED: { title: 'Mass Action Detected', module: 'AMA' },

  SPAM_DETECTED: { title: 'Spam Detected', module: 'AntiSpam' },
  MESSAGES_DELETED: { title: 'Messages Deleted', module: 'AntiSpam' },

  SUSPICIOUS_BOT: { title: 'Suspicious Bot Joined', module: 'BotProtection' },
  BOT_KICKED: { title: 'Bot Kicked', module: 'BotProtection' },

  YOUNG_ACCOUNT: { title: 'Young Account Detected', module: 'AgeVerify' },
  ACCOUNT_ACTION: { title: 'Account Age Action', module: 'AgeVerify' },

  MASS_JOIN_DETECTED: { title: 'Mass Join Detected', module: 'MassJoin' },

  USER_PUNISHED: { title: 'User Punished', module: 'System' },
  ROLES_STRIPPED: { title: 'Roles Stripped', module: 'System' },
  USER_TIMEOUT: { title: 'User Timed Out', module: 'System' },
  USER_KICKED: { title: 'User Kicked', module: 'System' },
  USER_BANNED: { title: 'User Banned', module: 'System' },

  LOG_CHANNEL_CREATED: { title: 'Log Channel Created', module: 'System' },
  MODULE_ERROR: { title: 'Module Error', module: 'System' },
};

// centralized logging and alert delivery manager shared across all antiraid protection modules
class LogManager {
  public channelCache: Map<string, string>;
  public alertChannelCache: Map<string, string>;
  public logQueue: Map<string, QueuedLogEntry[]>;
  public alertQueue: Map<string, QueuedLogEntry[]>;
  public processing: Set<string>;
  public alertProcessing: Set<string>;
  public channelCreating: Set<string>;
  public alertChannelCreating: Set<string>;
  public submissionSuspended: Set<string>;
  public suppressedChannels: Map<string, Set<string>>;
  public categoryLock: Map<string, Promise<CategoryChannel | null>>;
  public LOG_CHANNEL_NAME: string;
  public ALERT_CHANNEL_NAME: string;
  public CATEGORY_NAME: string;
  public MAX_BATCH_SIZE: number;
  public QUEUE_DELAY: number;

  constructor() {
    this.channelCache = new Map<string, string>();
    this.alertChannelCache = new Map<string, string>();
    this.logQueue = new Map<string, QueuedLogEntry[]>();
    this.alertQueue = new Map<string, QueuedLogEntry[]>();
    this.processing = new Set<string>();
    this.alertProcessing = new Set<string>();
    this.channelCreating = new Set<string>();
    this.alertChannelCreating = new Set<string>();
    this.submissionSuspended = new Set<string>();
    this.suppressedChannels = new Map<string, Set<string>>();
    this.categoryLock = new Map<string, Promise<CategoryChannel | null>>();

    this.LOG_CHANNEL_NAME = 'aero-logs';
    this.ALERT_CHANNEL_NAME = 'aero-alerts';
    this.CATEGORY_NAME = 'Aero';
    this.MAX_BATCH_SIZE = 10;
    this.QUEUE_DELAY = 500;
  }

  // registers a new event type dynamically for module extensibility
  public registerEventType(type: string, config: LogEventTypeConfig): void {
    logger.info(`[LogManager] registering event type "${type}"`);
    EVENT_TYPES[type] = config;
  }

  // resolves or recreates the per-guild aero-logs channel
  public async getLogChannel(guild: Guild): Promise<TextChannel | null> {
    return this._getOrCreateChannel(
      guild,
      this.LOG_CHANNEL_NAME,
      this.channelCache,
      this.channelCreating,
    );
  }

  // resolves or recreates the per-guild aero-alerts channel for interactive alerts
  public async getAlertChannel(guild: Guild): Promise<TextChannel | null> {
    return this._getOrCreateChannel(
      guild,
      this.ALERT_CHANNEL_NAME,
      this.alertChannelCache,
      this.alertChannelCreating,
    );
  }

  // ensures the private Aero category exists, serialized per guild via categoryLock
  public async ensureCategory(guild: Guild): Promise<CategoryChannel | null> {
    const categoryName = this.CATEGORY_NAME;
    const existing = guild.channels.cache.find(
      (c): c is CategoryChannel => c.type === ChannelType.GuildCategory && c.name === categoryName,
    );
    if (existing !== undefined) {
      return existing;
    }

    const pending = this.categoryLock.get(guild.id);
    if (pending !== undefined) {
      return pending;
    }

    const creationPromise = (async (): Promise<CategoryChannel | null> => {
      try {
        const rechecked = guild.channels.cache.find(
          (c): c is CategoryChannel =>
            c.type === ChannelType.GuildCategory && c.name === categoryName,
        );
        if (rechecked !== undefined) {
          return rechecked;
        }

        const created = await guild.channels.create({
          name: categoryName,
          type: ChannelType.GuildCategory,
          permissionOverwrites: [
            {
              id: guild.id,
              deny: [PermissionFlagsBits.ViewChannel],
            },
          ],
        });

        try {
          await created.setPosition(guild.channels.cache.size + 1);
        } catch (posError: unknown) {
          logger.warn(
            `[LogManager] could not reposition category in guild ${guild.id}: ${formatError(posError)}`,
          );
        }
        return created;
      } catch (err: unknown) {
        logger.error(
          `[LogManager] failed to create category in ${guild.name} (${guild.id}): ${formatError(err)}`,
        );
        return null;
      } finally {
        this.categoryLock.delete(guild.id);
      }
    })();

    this.categoryLock.set(guild.id, creationPromise);
    return creationPromise;
  }

  // checks l1 -> redis -> mongodb whether auto-creation is permanently suppressed for a log channel in this guild
  public async isChannelSuppressed(guildId: string, channelName: string): Promise<boolean> {
    const l1Set = this.suppressedChannels.get(guildId);
    if (l1Set !== undefined) {
      return l1Set.has(channelName);
    }

    const redis = getRedisClient();
    const redisKey = `aero:logmgr:suppressed:${guildId}`;
    if (redis.isAvailable()) {
      try {
        const raw = await redis.get(redisKey);
        if (raw !== null) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const loaded = new Set<string>(parsed.map((v) => String(v)));
            this.suppressedChannels.set(guildId, loaded);
            return loaded.has(channelName);
          }
        }
      } catch (err: unknown) {
        logger.warn(`[LogManager] redis suppressed check failed for ${guildId}: ${formatError(err)}`);
      }
    }

    try {
      const mongoClient = await getClient();
      const doc = await mongoClient
        .db('antiraid')
        .collection<{ guildId: string; suppressedChannels?: string[] }>('log_channel_preferences')
        .findOne({ guildId });

      const loaded = new Set<string>(
        Array.isArray(doc?.suppressedChannels) ? doc.suppressedChannels : [],
      );
      this.suppressedChannels.set(guildId, loaded);

      if (redis.isAvailable()) {
        await redis.set(redisKey, JSON.stringify(Array.from(loaded)), 3600).catch(() => {});
      }
      return loaded.has(channelName);
    } catch (err: unknown) {
      logger.warn(`[LogManager] mongodb suppressed check failed for ${guildId}: ${formatError(err)}`);
      return false;
    }
  }

  // permanently suppresses auto-creation of aero-logs or aero-alerts in redis + mongodb
  public async suppressChannelAutoCreate(
    guildId: string,
    channelName: string,
    deletedByUserId: string,
  ): Promise<void> {
    let set = this.suppressedChannels.get(guildId);
    if (set === undefined) {
      await this.isChannelSuppressed(guildId, channelName);
      set = this.suppressedChannels.get(guildId) ?? new Set<string>();
    }
    set.add(channelName);
    this.suppressedChannels.set(guildId, set);

    const list = Array.from(set);
    const redis = getRedisClient();
    if (redis.isAvailable()) {
      await redis.set(`aero:logmgr:suppressed:${guildId}`, JSON.stringify(list), 3600).catch(() => {});
    }

    try {
      const mongoClient = await getClient();
      await mongoClient
        .db('antiraid')
        .collection('log_channel_preferences')
        .updateOne(
          { guildId },
          {
            $set: {
              guildId,
              suppressedChannels: list,
              lastDeletedBy: deletedByUserId,
              updatedAt: new Date(),
            },
          },
          { upsert: true },
        );
    } catch (err: unknown) {
      logger.error(
        `[LogManager] failed persisting suppressed channel "${channelName}" for ${guildId}: ${formatError(err)}`,
      );
    }
  }

  // internal helper to resolve or create aero-logs / aero-alerts without race conditions
  public async _getOrCreateChannel(
    guild: Guild,
    channelName: string,
    cacheMap: Map<string, string>,
    creationSet: Set<string>,
  ): Promise<TextChannel | null> {
    const guildId = guild.id;

    const cachedId = cacheMap.get(guildId);
    if (cachedId !== undefined) {
      const cachedChannel = guild.channels.cache.get(cachedId);
      if (cachedChannel?.type === ChannelType.GuildText) {
        return cachedChannel;
      }
      cacheMap.delete(guildId);
    }

    const foundChannel = guild.channels.cache.find(
      (c): c is TextChannel => c.name === channelName && c.type === ChannelType.GuildText,
    );
    if (foundChannel !== undefined) {
      cacheMap.set(guildId, foundChannel.id);
      const category = await this.ensureCategory(guild);
      if (category !== null && foundChannel.parentId !== category.id) {
        try {
          await foundChannel.setParent(category.id, { lockPermissions: false });
        } catch (moveErr: unknown) {
          logger.warn(
            `[LogManager] failed to move ${channelName} into category in ${guildId}: ${formatError(moveErr)}`,
          );
        }
      }
      return foundChannel;
    }

    if (this.submissionSuspended.has(guildId)) {
      return null;
    }

    if (await this.isChannelSuppressed(guildId, channelName)) {
      return null;
    }

    if (creationSet.has(guildId)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      return (
        guild.channels.cache.find(
          (c): c is TextChannel => c.name === channelName && c.type === ChannelType.GuildText,
        ) ?? null
      );
    }

    creationSet.add(guildId);
    try {
      const me = guild.members.me;
      if (me?.permissions.has(PermissionFlagsBits.ManageChannels) !== true) {
        return null;
      }

      const category = await this.ensureCategory(guild);
      const created = await guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: category !== null ? category.id : undefined,
        permissionOverwrites: [
          {
            id: guild.id,
            deny: [PermissionFlagsBits.ViewChannel],
          },
          {
            id: me.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.EmbedLinks,
            ],
          },
        ],
        reason: 'Aero LogManager: Auto-regenerated channel',
      });

      if (category !== null && created.parentId !== category.id) {
        try {
          await created.setParent(category.id, { lockPermissions: false });
        } catch (parentErr: unknown) {
          logger.warn(
            `[LogManager] failed to ensure parent category for ${channelName} in ${guildId}: ${formatError(parentErr)}`,
          );
        }
      }

      cacheMap.set(guildId, created.id);
      if (channelName === this.LOG_CHANNEL_NAME) {
        await this.sendEmbed(
          created,
          this.buildEmbed('LOG_CHANNEL_CREATED', {
            description: 'Log channel was auto-regenerated.',
          }),
        );
      }
      return created;
    } catch (error: unknown) {
      logger.error(
        `[LogManager] failed to create ${channelName} in guild ${guildId}: ${formatError(error)}`,
      );
      return null;
    } finally {
      creationSet.delete(guildId);
    }
  }

  // constructs a monochrome plain embed with color left unset and no decorative emojis
  public buildEmbed(eventType: string, data: LogEventData = {}): EmbedBuilder {
    const config = EVENT_TYPES[eventType] ?? {
      title: eventType,
      module: 'System',
    };

    const fields: APIEmbedField[] = [];

    if (data.executor !== undefined) {
      const exec = data.executor;
      const execName = exec.username ?? exec.user?.username ?? 'Unknown';
      const execId = exec.id ?? exec.user?.id ?? 'N/A';
      const isBot = exec.bot ?? exec.user?.bot ?? false;
      fields.push({
        name: 'Executor',
        value: `**${execName}**${isBot ? ' [BOT]' : ''}\n<@${execId}>`,
        inline: true,
      });
    }

    if (data.target !== undefined) {
      const target = data.target;
      const targetName = target.name ?? target.username ?? target.user?.username ?? 'Unknown';
      const targetId = target.id ?? target.user?.id ?? 'N/A';
      fields.push({
        name: 'Target',
        value: `**${targetName}**\nID: ${targetId}`,
        inline: true,
      });
    }

    if (Array.isArray(data.fields)) {
      for (const field of data.fields) {
        fields.push({
          name: field.name,
          value: field.value.slice(0, 1024),
          inline: field.inline ?? false,
        });
      }
    }

    if (typeof data.reason === 'string' && data.reason.trim().length > 0) {
      fields.push({
        name: 'Reason',
        value: data.reason.slice(0, 1024),
        inline: false,
      });
    }

    return createPlainEmbed({
      title: config.title,
      description: data.description,
      fields,
      footer: `${config.module} | Aero Anti-Raid`,
      timestamp: true,
    });
  }

  // sends a single embed to a log channel with explicit error logging
  public async sendEmbed(channel: TextChannel, embed: EmbedBuilder): Promise<boolean> {
    try {
      await channel.send({ embeds: [embed] });
      return true;
    } catch (error: unknown) {
      logger.error(`[LogManager] failed to send log embed: ${formatError(error)}`);
      return false;
    }
  }

  // queues a log entry for batched delivery to aero-logs
  public log(guild: Guild | null | undefined, eventType: string, data: LogEventData = {}): Promise<boolean> {
    if (guild === null || guild === undefined) {
      return Promise.resolve(false);
    }
    const guildId = guild.id;
    let queue = this.logQueue.get(guildId);
    if (queue === undefined) {
      queue = [];
      this.logQueue.set(guildId, queue);
    }

    queue.push({
      eventType,
      data,
      timestamp: Date.now(),
    });

    if (!this.processing.has(guildId)) {
      void this.processQueue(guildId, guild);
    }
    return Promise.resolve(true);
  }

  // flushes queued log entries in batches up to MAX_BATCH_SIZE per discord message
  public async processQueue(guildId: string, guild: Guild): Promise<void> {
    if (this.processing.has(guildId)) return;
    this.processing.add(guildId);
    try {
      const channel = await this.getLogChannel(guild);
      if (channel === null) {
        logger.warn(`[LogManager] no log channel for ${guild.name} (${guildId}), clearing queue`);
        this.logQueue.delete(guildId);
        return;
      }

      let queue = this.logQueue.get(guildId);
      while (queue !== undefined && queue.length > 0) {
        const batch = queue.splice(0, this.MAX_BATCH_SIZE);
        const embeds = batch.map((item) => this.buildEmbed(item.eventType, item.data));
        try {
          await channel.send({ embeds });
        } catch (error: unknown) {
          if (getDiscordErrorCode(error) === 10003) {
            this.channelCache.delete(guildId);
            const newChannel = await this.getLogChannel(guild);
            if (newChannel !== null) {
              await newChannel.send({ embeds });
            }
          } else {
            logger.error(
              `[LogManager] queue processing error in guild ${guildId}: ${formatError(error)}`,
            );
          }
        }

        if (queue.length > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.QUEUE_DELAY));
        }
        queue = this.logQueue.get(guildId);
      }
    } catch (error: unknown) {
      logger.error(`[LogManager] unexpected processQueue failure: ${formatError(error)}`);
    } finally {
      this.processing.delete(guildId);
    }
  }

  // delivers an immediate interactive alert embed to aero-alerts
  public async logAlert(
    guild: Guild | null | undefined,
    payload: { embed: EmbedBuilder; components?: MessageComponents },
  ): Promise<Message | false | null> {
    if (guild === null || guild === undefined) {
      return false;
    }

    const components = payload.components ?? [];
    try {
      const channel = await this.getAlertChannel(guild);
      if (channel === null) return false;
      const message = await channel.send({
        embeds: [payload.embed],
        components,
      });
      return message;
    } catch (error: unknown) {
      if (getDiscordErrorCode(error) === 10003) {
        this.alertChannelCache.delete(guild.id);
        try {
          const newChannel = await this.getAlertChannel(guild);
          if (newChannel !== null) {
            return await newChannel.send({
              embeds: [payload.embed],
              components,
            });
          }
        } catch (retryError: unknown) {
          logger.error(
            `[LogManager] failed alert retry in guild ${guild.id}: ${formatError(retryError)}`,
          );
        }
      } else {
        logger.error(
          `[LogManager] failed to send alert in guild ${guild.id}: ${formatError(error)}`,
        );
      }
      return null;
    }
  }

  public async logChannelChange(
    guild: Guild,
    action: string,
    channel: { id?: string; name?: string; type?: number },
    executor: User,
  ): Promise<boolean> {
    const eventType = `CHANNEL_${action.toUpperCase()}`;
    return this.log(guild, eventType, {
      target: channel,
      executor,
      fields: [
        {
          name: 'Channel Type',
          value: channel.type !== undefined ? String(channel.type) : 'Text',
          inline: true,
        },
      ],
    });
  }

  public async logRoleChange(
    guild: Guild,
    action: string,
    role: LogSubjectLike,
    executor: User,
    extraFields: APIEmbedField[] = [],
  ): Promise<boolean> {
    const eventType = `ROLE_${action.toUpperCase()}`;
    return this.log(guild, eventType, {
      target: role,
      executor,
      fields: extraFields,
    });
  }

  public async logPunishment(
    guild: Guild,
    action: string,
    target: LogSubjectLike,
    executor: User,
    reason: string,
  ): Promise<boolean> {
    const actionMap: Record<string, string> = {
      timeout: 'USER_TIMEOUT',
      kick: 'USER_KICKED',
      ban: 'USER_BANNED',
      strip: 'ROLES_STRIPPED',
    };
    return this.log(guild, actionMap[action] ?? 'USER_PUNISHED', {
      target,
      executor,
      reason,
    });
  }

  public invalidateCache(guildId: string): void {
    this.channelCache.delete(guildId);
    this.alertChannelCache.delete(guildId);
  }

  public suspendRecreation(guildId: string, duration = 60_000): void {
    this.submissionSuspended.add(guildId);
    logger.info(`[LogManager] suspended channel recreation for ${guildId} for ${String(duration)}ms`);
    const timer = setTimeout(() => {
      this.submissionSuspended.delete(guildId);
    }, duration);
    timer.unref();
  }

  public getEventTypes(): string[] {
    return Object.keys(EVENT_TYPES);
  }
}

export default new LogManager();
export { EVENT_TYPES };
