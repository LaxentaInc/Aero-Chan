import { ChannelType, Message } from 'discord.js';
import {
  getOrHydrate,
  REDIS_KEYS,
  REDIS_TTL,
  writeThrough,
} from '../cache/redisCache';
import type { AutoModConfig } from '../types/antiraid';
import type { ClientAutoModHandle, ExtendedClient } from '../types/client';
import { getCollection } from '../utils/CloudDB';
import { logger } from '../utils/logger';
import { createPlainEmbed } from '../utils/plainEmbed';
import { getRedisClient } from '../utils/redisClient';
import {
  initAutoModButtons,
  registerAutoModButtons,
} from './helpers/automod/buttons';
import {
  AutoModEvaluationResult,
  AutoModMessageLike,
  evaluateMessage as evaluateRuleMessage,
  normalizeAutoModConfig,
} from './helpers/automod/rules';

const AUTOMOD_DB_NAME = 'antiraid';
const AUTOMOD_COLLECTION = 'automod_configs';
const BENIGN_DISCORD_CODES = new Set<number>([10008, 10062, 50001, 50007, 50013]);

interface AutoModConfigDocument {
  guildId: string;
  config?: Partial<AutoModConfig>;
  lastUpdated?: Date;
}

// structural subset of guild/channel/member methods used during enforcement and logging
interface EnforceableMemberLike {
  id?: string;
  moderatable?: boolean;
  kickable?: boolean;
  timeout?: (durationMs: number, reason?: string) => Promise<unknown>;
  kick?: (reason?: string) => Promise<unknown>;
}

interface SendableChannelLike {
  id?: string;
  type?: ChannelType;
  send: (payload: { content?: string; embeds?: unknown[] }) => Promise<unknown>;
}

interface GuildLike {
  id: string;
  name?: string;
  channels?: {
    cache?: {
      get: (id: string) => unknown;
    };
    fetch?: (id: string) => Promise<unknown>;
  };
}

interface EnforceableMessageLike extends AutoModMessageLike {
  guild?: GuildLike | null;
  channel?: unknown;
  delete?: () => Promise<unknown>;
  member?: (AutoModMessageLike['member'] & EnforceableMemberLike) | null;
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

function isSendableChannel(value: unknown): value is SendableChannelLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'send' in value &&
    typeof (value as { send?: unknown }).send === 'function'
  );
}

// manages per-guild automod configs (l1 -> redis -> mongodb) and enforces message rules
export class AutoModManager implements ClientAutoModHandle {
  private readonly configs = new Map<string, AutoModConfig>();
  public client: ExtendedClient | null = null;

  public setClient(client: ExtendedClient): void {
    this.client = client;
    client.automod = this;
    initAutoModButtons(client, this);
  }

  // clears in-memory l1 cache for a guild or all guilds (used in tests and guild leave cleanup)
  public clearCache(guildId?: string): void {
    if (typeof guildId === 'string' && guildId.length > 0) {
      this.configs.delete(guildId);
      return;
    }
    this.configs.clear();
  }

  // synchronous config read from l1 cache with canonical default fallback
  public getConfig(guildId: string): AutoModConfig {
    const cached = this.configs.get(guildId);
    return normalizeAutoModConfig(cached ?? null);
  }

  // redis-first async config hydration: l1 -> redis -> mongodb -> defaults
  public async getConfigAsync(guildId: string): Promise<AutoModConfig> {
    const redisKey = REDIS_KEYS.cfg('automod', guildId);
    const hydrationStatus = { cleanMiss: false };

    const hydrated = await getOrHydrate<AutoModConfig>(
      redisKey,
      REDIS_TTL.CONFIG,
      async (): Promise<AutoModConfig | null> => {
        try {
          const collection = await getCollection<AutoModConfigDocument>(
            AUTOMOD_COLLECTION,
            AUTOMOD_DB_NAME,
          );
          const doc = await collection.findOne({ guildId });
          if (doc === null) {
            hydrationStatus.cleanMiss = true;
            return null;
          }
          const rawConfig =
            doc.config ?? (doc as unknown as Partial<AutoModConfig>);
          return normalizeAutoModConfig(rawConfig);
        } catch (error: unknown) {
          logger.warn(
            `[AutoMod] mongodb hydration skipped for guild ${guildId}: ${formatErrorMessage(error)}`,
          );
          return null;
        }
      },
      {
        get: (): AutoModConfig | undefined => this.configs.get(guildId),
        set: (_key: string, value: AutoModConfig): void => {
          this.configs.set(guildId, normalizeAutoModConfig(value));
        },
      },
    );

    if (hydrated !== null) {
      const normalized = normalizeAutoModConfig(hydrated);
      this.configs.set(guildId, normalized);
      return normalized;
    }

    const defaults = normalizeAutoModConfig(null);
    if (hydrationStatus.cleanMiss) {
      this.configs.set(guildId, defaults);
      const redis = getRedisClient();
      if (redis.isAvailable()) {
        try {
          await redis.set(redisKey, JSON.stringify(defaults), REDIS_TTL.CONFIG);
        } catch (error: unknown) {
          logger.warn(
            `[AutoMod] failed caching default config in redis for guild ${guildId}: ${formatErrorMessage(error)}`,
          );
        }
      }
    }

    return defaults;
  }

  // merges partial updates and writes through to l1, redis, and mongodb automod_configs
  public async updateConfig(
    guildId: string,
    partial: Partial<AutoModConfig>,
  ): Promise<AutoModConfig> {
    const current = await this.getConfigAsync(guildId);
    const merged = normalizeAutoModConfig({ ...current, ...partial });
    const redisKey = REDIS_KEYS.cfg('automod', guildId);

    await writeThrough<AutoModConfig>(
      redisKey,
      REDIS_TTL.CONFIG,
      merged,
      async (value: AutoModConfig): Promise<boolean> => {
        try {
          const collection = await getCollection<AutoModConfigDocument>(
            AUTOMOD_COLLECTION,
            AUTOMOD_DB_NAME,
          );
          await collection.updateOne(
            { guildId },
            {
              $set: {
                guildId,
                config: value,
                lastUpdated: new Date(),
              },
            },
            { upsert: true },
          );
          return true;
        } catch (error: unknown) {
          logger.error(
            `[AutoMod] failed persisting config to mongodb for guild ${guildId}: ${formatErrorMessage(error)}`,
          );
          return false;
        }
      },
      {
        set: (_key: string, value: AutoModConfig): void => {
          this.configs.set(guildId, value);
        },
      },
    );

    this.configs.set(guildId, merged);
    return merged;
  }

  // pure evaluation wrapper using explicit config or current l1 guild config
  public evaluateMessage(
    message: AutoModMessageLike,
    config?: AutoModConfig,
  ): AutoModEvaluationResult {
    const targetConfig =
      config ??
      this.getConfig(
        typeof message.guildId === 'string' && message.guildId.length > 0
          ? message.guildId
          : 'global',
      );
    return evaluateRuleMessage(message, targetConfig);
  }

  // evaluates incoming guild messages, enforces configured action, and logs violations
  public async handleMessage(
    message: Message | AutoModMessageLike,
  ): Promise<boolean> {
    const candidate = message as EnforceableMessageLike;
    const guildId = candidate.guild?.id ?? candidate.guildId ?? null;
    if (guildId === null || guildId.length === 0) {
      return false;
    }

    if (candidate.author.bot === true) {
      return false;
    }

    const config = await this.getConfigAsync(guildId);
    const evaluation = evaluateRuleMessage(candidate, config);
    if (!evaluation.violated) {
      return false;
    }

    const reason = evaluation.reason ?? 'AutoMod rule violated';
    const ruleLabel = evaluation.rule ?? 'unknown';

    await this.deleteOffendingMessage(candidate, guildId);

    switch (config.action) {
      case 'delete':
        break;
      case 'warn':
        await this.sendChannelWarning(candidate, guildId, ruleLabel, reason);
        break;
      case 'timeout':
        await this.applyTimeout(candidate, guildId, config.timeoutSeconds, reason);
        break;
      case 'kick':
        await this.applyKick(candidate, guildId, reason);
        break;
    }

    await this.sendModLog(candidate, guildId, config, evaluation);
    return true;
  }

  private async deleteOffendingMessage(
    message: EnforceableMessageLike,
    guildId: string,
  ): Promise<void> {
    if (typeof message.delete !== 'function') {
      return;
    }
    try {
      await message.delete();
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code !== undefined && BENIGN_DISCORD_CODES.has(code)) {
        logger.warn(
          `[AutoMod] skipped message delete in guild ${guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[AutoMod] failed deleting violating message in guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  private async sendChannelWarning(
    message: EnforceableMessageLike,
    guildId: string,
    rule: string,
    reason: string,
  ): Promise<void> {
    if (!isSendableChannel(message.channel)) {
      return;
    }
    const embed = createPlainEmbed({
      title: 'AutoMod Warning',
      description: `<@${message.author.id}>, your message violated server rules.`,
      fields: [
        { name: 'Rule', value: rule, inline: true },
        { name: 'Reason', value: reason, inline: true },
      ],
      timestamp: true,
    });
    try {
      await message.channel.send({ embeds: [embed] });
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code !== undefined && BENIGN_DISCORD_CODES.has(code)) {
        logger.warn(
          `[AutoMod] skipped channel warning in guild ${guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[AutoMod] failed sending warning in guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  private async applyTimeout(
    message: EnforceableMessageLike,
    guildId: string,
    timeoutSeconds: number,
    reason: string,
  ): Promise<void> {
    const member = message.member;
    if (member === null || member === undefined || typeof member.timeout !== 'function') {
      logger.warn(
        `[AutoMod] skipped timeout for user ${message.author.id} in guild ${guildId}: member handle unavailable`,
      );
      return;
    }
    if (member.moderatable === false) {
      logger.warn(
        `[AutoMod] skipped timeout for user ${message.author.id} in guild ${guildId}: member not moderatable`,
      );
      return;
    }
    try {
      await member.timeout(timeoutSeconds * 1000, `AutoMod: ${reason}`);
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code !== undefined && BENIGN_DISCORD_CODES.has(code)) {
        logger.warn(
          `[AutoMod] timeout skipped for user ${message.author.id} in guild ${guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[AutoMod] failed timing out user ${message.author.id} in guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  private async applyKick(
    message: EnforceableMessageLike,
    guildId: string,
    reason: string,
  ): Promise<void> {
    const member = message.member;
    if (member === null || member === undefined || typeof member.kick !== 'function') {
      logger.warn(
        `[AutoMod] skipped kick for user ${message.author.id} in guild ${guildId}: member handle unavailable`,
      );
      return;
    }
    if (member.kickable === false) {
      logger.warn(
        `[AutoMod] skipped kick for user ${message.author.id} in guild ${guildId}: member not kickable`,
      );
      return;
    }
    try {
      await member.kick(`AutoMod: ${reason}`);
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code !== undefined && BENIGN_DISCORD_CODES.has(code)) {
        logger.warn(
          `[AutoMod] kick skipped for user ${message.author.id} in guild ${guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[AutoMod] failed kicking user ${message.author.id} in guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  private async sendModLog(
    message: EnforceableMessageLike,
    guildId: string,
    config: AutoModConfig,
    evaluation: AutoModEvaluationResult,
  ): Promise<void> {
    if (config.logChannelId === null || message.guild === null || message.guild === undefined) {
      return;
    }

    let channel: unknown = message.guild.channels?.cache?.get(config.logChannelId);
    if (
      (channel === undefined || channel === null) &&
      typeof message.guild.channels?.fetch === 'function'
    ) {
      try {
        channel = await message.guild.channels.fetch(config.logChannelId);
      } catch (error: unknown) {
        logger.warn(
          `[AutoMod] failed fetching log channel ${config.logChannelId} in guild ${guildId}: ${formatErrorMessage(error)}`,
        );
        return;
      }
    }

    if (!isSendableChannel(channel)) {
      return;
    }

    const fields = [
      {
        name: 'User',
        value: `<@${message.author.id}> (${message.author.id})`,
        inline: true,
      },
      {
        name: 'Channel',
        value: `<#${message.channelId}>`,
        inline: true,
      },
      {
        name: 'Action',
        value:
          config.action === 'timeout'
            ? `timeout (${String(config.timeoutSeconds)}s)`
            : config.action,
        inline: true,
      },
      {
        name: 'Rule',
        value: evaluation.rule ?? 'unknown',
        inline: true,
      },
      {
        name: 'Reason',
        value: evaluation.reason ?? 'Rule violated',
        inline: false,
      },
    ];

    if (typeof evaluation.matched === 'string' && evaluation.matched.length > 0) {
      fields.push({
        name: 'Matched',
        value: evaluation.matched.slice(0, 200),
        inline: false,
      });
    }

    const logEmbed = createPlainEmbed({
      title: 'AutoMod Action Taken',
      fields,
      footer: 'Aero AutoMod',
      timestamp: true,
    });

    try {
      await channel.send({ embeds: [logEmbed] });
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code !== undefined && BENIGN_DISCORD_CODES.has(code)) {
        logger.warn(
          `[AutoMod] skipped sending log to channel ${config.logChannelId} in guild ${guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[AutoMod] failed sending log to channel ${config.logChannelId} in guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  // synchronizes guild automod config into l1 and redis caches
  public async _syncAutoModRules(
    guildId: string,
    config?: AutoModConfig,
  ): Promise<AutoModConfig> {
    const resolved =
      config !== undefined
        ? normalizeAutoModConfig(config)
        : await this.getConfigAsync(guildId);

    this.configs.set(guildId, resolved);
    const redis = getRedisClient();
    if (redis.isAvailable()) {
      try {
        await redis.set(
          REDIS_KEYS.cfg('automod', guildId),
          JSON.stringify(resolved),
          REDIS_TTL.CONFIG,
        );
      } catch (error: unknown) {
        logger.error(
          `[AutoMod] _syncAutoModRules redis write failed for guild ${guildId}: ${formatErrorMessage(error)}`,
        );
      }
    }

    return resolved;
  }

  // returns structured automod status summary for commands and diagnostics
  public getStatus(guildId: string): Record<string, unknown> {
    const config = this.getConfig(guildId);
    return {
      moduleName: 'automod',
      enabled: config.enabled,
      action: config.action,
      timeoutSeconds: config.timeoutSeconds,
      rules: {
        badWords: config.badWordsEnabled,
        inviteLinks: config.inviteLinksEnabled,
        capsFilter: config.capsFilterEnabled,
        mentionSpam: config.mentionSpamEnabled,
        zalgo: config.zalgoEnabled,
      },
      badWordsCount: config.badWords.length,
      exemptRolesCount: config.exemptRoles.length,
      exemptChannelsCount: config.exemptChannels.length,
      logChannelId: config.logChannelId,
      config,
    };
  }

  // enables or disables automod for a guild using write-through persistence
  public async toggleModule(guildId: string, enabled: boolean): Promise<boolean> {
    const updated = await this.updateConfig(guildId, { enabled });
    return updated.enabled === enabled;
  }
}

export const autoMod = new AutoModManager();

// bind singleton manager to the automod: button prefix router after instantiation
registerAutoModButtons(autoMod);

export { registerAutoModButtons, initAutoModButtons };
export default autoMod;
