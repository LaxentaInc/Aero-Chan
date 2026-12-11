import { Message, PermissionFlagsBits } from 'discord.js';
import GuildPrefix from '../../../models/GuildPrefix';
import { getRedisClient } from '../../../utils/redisClient';
import { REDIS_KEYS, REDIS_TTL } from '../../../cache/redisCache';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';
import type { ExtendedClient } from '../../../types/client';

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unwrapPlainStringPrefix(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 3) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return raw;
    }
  }
  return raw;
}

async function resolveCurrentPrefix(
  guildId: string,
  extClient: ExtendedClient,
): Promise<string> {
  const cached = extClient.prefixCache.get(guildId);
  if (cached !== undefined) {
    return cached;
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(REDIS_KEYS.prefix(guildId));
      if (raw !== null) {
        const normalized = unwrapPlainStringPrefix(raw);
        extClient.prefixCache.set(guildId, normalized);
        return normalized;
      }
    } catch (error: unknown) {
      logger.error(
        `[Prefix:setprefix] redis read failed for guild ${guildId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  try {
    const rawDoc: unknown = await GuildPrefix.findOne({ guildId });
    if (
      typeof rawDoc === 'object' &&
      rawDoc !== null &&
      'prefix' in rawDoc &&
      typeof rawDoc.prefix === 'string' &&
      rawDoc.prefix.length > 0
    ) {
      const prefix = rawDoc.prefix;
      extClient.prefixCache.set(guildId, prefix);
      if (redis.isAvailable()) {
        await redis.set(REDIS_KEYS.prefix(guildId), prefix, REDIS_TTL.PREFIX);
      }
      return prefix;
    }
  } catch (error: unknown) {
    logger.error(
      `[Prefix:setprefix] mongodb read failed for guild ${guildId}: ${formatErrorMessage(error)}`,
    );
  }

  return '!';
}

// prefix !setprefix command writing through l1 cache, redis (aero:prefix:{guildId}), and mongodb GuildPrefix
export default {
  name: 'setprefix',
  description: 'Set a custom prefix for this server.',
  aliases: ['prefix', 'changeprefix'],
  usage: '!setprefix <new prefix>',
  async execute(message: Message, args: string[]): Promise<void> {
    if (message.guild === null || message.member === null) {
      await message.reply('This command can only be used inside a server.');
      return;
    }

    if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
      await message.reply('You need **Administrator** permission to change the prefix.');
      return;
    }

    const extClient = message.client as ExtendedClient;
    const guildId = message.guild.id;

    if (args.length === 0 || args[0].trim().length === 0) {
      const currentPrefix = await resolveCurrentPrefix(guildId, extClient);
      const embed = createPlainEmbed({
        title: 'Server Prefix',
        description: `Current prefix: \`${currentPrefix}\`\nUsage: \`!setprefix <new prefix>\` (must be one character).`,
      });
      await message.reply({ embeds: [embed] });
      return;
    }

    const newPrefix = args[0];
    if (newPrefix.length !== 1) {
      await message.reply('The prefix must be exactly **one character**.');
      return;
    }

    try {
      await GuildPrefix.findOneAndUpdate(
        { guildId },
        { guildId, prefix: newPrefix },
        { new: true, upsert: true },
      );

      extClient.prefixCache.set(guildId, newPrefix);

      const redis = getRedisClient();
      if (redis.isAvailable()) {
        const wrote = await redis.set(
          REDIS_KEYS.prefix(guildId),
          newPrefix,
          REDIS_TTL.PREFIX,
        );
        if (!wrote) {
          logger.warn(`[Prefix:setprefix] redis.set returned false for guild ${guildId}`);
        }
      }

      const embed = createPlainEmbed({
        title: 'Prefix Updated',
        description: `Server prefix updated to \`${newPrefix}\`.`,
      });
      await message.reply({ embeds: [embed] });
      logger.info(`[Prefix:setprefix] updated prefix for guild ${guildId}: ${newPrefix}`);
    } catch (error: unknown) {
      logger.error(
        `[Prefix:setprefix] error updating prefix for guild ${guildId}: ${formatErrorMessage(error)}`,
      );
      await message.reply('There was an error updating the prefix. Please try again.');
    }
  },
};
