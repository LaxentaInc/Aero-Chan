import { Message } from 'discord.js';
import AFK from '../../../models/Afk';
import {
  getOrHydrate,
  L1CacheReadable,
  L1CacheWritable,
  REDIS_KEYS,
  REDIS_TTL,
  writeThrough,
} from '../../../cache/redisCache';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';
import type { AfkEntry, ExtendedClient } from '../../../types/client';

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

function createAfkL1Adapter(
  extClient: ExtendedClient,
  l1Key: string,
): L1CacheReadable<AfkEntry> & L1CacheWritable<AfkEntry> {
  return {
    get: () => extClient.afkCache.get(l1Key),
    set: (_redisKey, value) => {
      extClient.afkCache.set(l1Key, value);
    },
  };
}

// prefix !afk command storing status via l1 cache, redis (aero:afk:{guildId}:{userId}), and canonical Afk model
export default {
  name: 'afk',
  description: 'Set your AFK status (prefix-based)',
  async execute(message: Message, args: string[]): Promise<void> {
    if (message.guild === null) {
      await message.reply('This command can only be used inside a server.');
      return;
    }

    const userId = message.author.id;
    const guildId = message.guild.id;
    const extClient = message.client as ExtendedClient;
    const redisKey = REDIS_KEYS.afk(guildId, userId);
    const l1Key = `${guildId}-${userId}`;
    const l1Adapter = createAfkL1Adapter(extClient, l1Key);

    try {
      const existingAfk = await getOrHydrate<AfkEntry>(
        redisKey,
        REDIS_TTL.AFK,
        async () => {
          const rawDoc: unknown = await AFK.findOne({ guildId, userId });
          if (typeof rawDoc !== 'object' || rawDoc === null) {
            return null;
          }
          const doc = rawDoc as {
            guildId?: unknown;
            userId?: unknown;
            reason?: unknown;
            timestamp?: unknown;
          };
          if (typeof doc.guildId !== 'string' || typeof doc.userId !== 'string') {
            return null;
          }
          const timestampValue =
            doc.timestamp instanceof Date ||
            typeof doc.timestamp === 'number' ||
            typeof doc.timestamp === 'string'
              ? doc.timestamp
              : Date.now();
          return {
            guildId: doc.guildId,
            userId: doc.userId,
            reason: typeof doc.reason === 'string' ? doc.reason : 'AFK',
            timestamp: timestampValue,
          };
        },
        l1Adapter,
      );

      if (existingAfk !== null) {
        await message.reply({
          embeds: [
            createPlainEmbed({
              description: 'You are already marked as AFK.',
            }),
          ],
        });
        return;
      }

      const reason = args.join(' ').trim() || 'AFK';
      const now = new Date();
      const newEntry: AfkEntry = {
        guildId,
        userId,
        reason,
        timestamp: now.toISOString(),
      };

      const persisted = await writeThrough<AfkEntry>(
        redisKey,
        REDIS_TTL.AFK,
        newEntry,
        async (val) => {
          await AFK.findOneAndUpdate(
            { guildId: val.guildId, userId: val.userId },
            {
              guildId: val.guildId,
              userId: val.userId,
              reason: val.reason,
              timestamp: now,
            },
            { upsert: true, new: true },
          );
          return true;
        },
        l1Adapter,
      );

      if (!persisted) {
        throw new Error('Failed to persist AFK status to MongoDB');
      }

      const member = message.guild.members.cache.get(userId);
      if (member !== undefined && !member.displayName.includes('[AFK]')) {
        try {
          await member.setNickname(`[AFK] ${member.displayName}`.slice(0, 32));
        } catch (nickError: unknown) {
          const code = getDiscordErrorCode(nickError);
          if (code === 50013) {
            logger.warn(
              `[Prefix:afk] missing ManageNicknames/hierarchy permission for ${userId} in ${guildId}`,
            );
          } else {
            logger.warn(
              `[Prefix:afk] unable to update nickname for ${userId} in ${guildId}: ${formatErrorMessage(nickError)}`,
            );
          }
        }
      }

      await message.reply({
        embeds: [
          createPlainEmbed({
            description: `${message.author.toString()} is now AFK: **${reason}**`,
          }),
        ],
      });
    } catch (error: unknown) {
      logger.error(
        `[Prefix:afk] error handling afk for ${userId} in ${guildId}: ${formatErrorMessage(error)}`,
      );
      await message.reply({
        embeds: [
          createPlainEmbed({
            description: 'An error occurred while setting your AFK status.',
          }),
        ],
      });
    }
  },
};
