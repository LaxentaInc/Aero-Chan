import {
  ChatInputCommandInteraction,
  Collection,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import AFK from '../../../models/Afk';
import {
  getOrHydrate,
  invalidate,
  L1CacheDeletable,
  L1CacheReadable,
  L1CacheWritable,
  REDIS_KEYS,
  REDIS_TTL,
  writeThrough,
} from '../../../cache/redisCache';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';
import type { AfkEntry, ExtendedClient } from '../../../types/client';

const cooldowns = new Collection<string, number>();
const COOLDOWN_DURATION = 30_000;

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
): L1CacheReadable<AfkEntry> & L1CacheWritable<AfkEntry> & L1CacheDeletable {
  return {
    get: () => extClient.afkCache.get(l1Key),
    set: (_redisKey, value) => {
      extClient.afkCache.set(l1Key, value);
    },
    delete: () => {
      extClient.afkCache.delete(l1Key);
    },
  };
}

function getTimeAFK(timestamp: Date | number | string): string {
  const tsMs =
    timestamp instanceof Date
      ? timestamp.getTime()
      : typeof timestamp === 'number'
        ? timestamp
        : new Date(timestamp).getTime();
  const diff = Math.max(0, Date.now() - (Number.isNaN(tsMs) ? Date.now() : tsMs));
  const hours = Math.floor(diff / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes)}m`;
  }
  return `${String(minutes)}m`;
}

async function updateNickname(member: GuildMember | null): Promise<void> {
  if (member === null) {
    return;
  }
  const currentNickname = member.displayName;
  if (!currentNickname.includes('[AFK]')) {
    try {
      await member.setNickname(`[AFK] ${currentNickname}`.slice(0, 32));
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 50013) {
        logger.warn(`[Slash:afk] missing permission to update nickname for ${member.id}`);
      } else {
        logger.warn(`[Slash:afk] unable to update nickname: ${formatErrorMessage(error)}`);
      }
    }
  }
}

async function resetNickname(member: GuildMember | null): Promise<void> {
  if (member === null) {
    return;
  }
  const currentNickname = member.displayName;
  if (currentNickname.includes('[AFK]')) {
    try {
      await member.setNickname(currentNickname.replace('[AFK] ', ''));
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 50013) {
        logger.warn(`[Slash:afk] missing permission to reset nickname for ${member.id}`);
      } else {
        logger.warn(`[Slash:afk] unable to reset nickname: ${formatErrorMessage(error)}`);
      }
    }
  }
}

// slash /afk toggle command backed by l1 cache, redis (aero:afk:{guildId}:{userId}), and canonical Afk model
export default {
  data: new SlashCommandBuilder()
    .setName('afk')
    .setDescription('Set your AFK status')
    .addStringOption((option) =>
      option.setName('reason').setDescription('Reason for going AFK').setRequired(false),
    ),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guild === null) {
      await interaction.reply({
        content: 'This command can only be used inside a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guildId = interaction.guild.id;
    const userId = interaction.user.id;
    const extClient = interaction.client as ExtendedClient;
    const redisKey = REDIS_KEYS.afk(guildId, userId);
    const l1Key = `${guildId}-${userId}`;
    const l1Adapter = createAfkL1Adapter(extClient, l1Key);
    const cooldownKey = `${userId}-afk`;

    try {
      const cooldownExpiration = cooldowns.get(cooldownKey);
      if (cooldownExpiration !== undefined && Date.now() < cooldownExpiration) {
        const remainingTime = Math.ceil((cooldownExpiration - Date.now()) / 1000);
        await interaction.reply({
          embeds: [
            createPlainEmbed({
              description: `Please wait ${String(remainingTime)} seconds before using AFK again.`,
            }),
          ],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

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

      const guildMember = interaction.guild.members.cache.get(userId) ?? null;

      if (existingAfk !== null) {
        await AFK.deleteOne({ guildId, userId });
        await invalidate(redisKey, l1Adapter);
        await resetNickname(guildMember);
        cooldowns.delete(cooldownKey);

        const timeAFK = getTimeAFK(existingAfk.timestamp);
        await interaction.reply({
          embeds: [
            createPlainEmbed({
              description: `Welcome back ${interaction.user.toString()}. You were AFK for ${timeAFK}.`,
            }),
          ],
        });
        return;
      }

      const reason = interaction.options.getString('reason') ?? 'AFK';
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

      cooldowns.set(cooldownKey, Date.now() + COOLDOWN_DURATION);
      await updateNickname(guildMember);

      await interaction.reply({
        embeds: [
          createPlainEmbed({
            description: `${interaction.user.toString()} is now AFK: ${reason}`,
            footer: 'Send any message in the server to clear your AFK status.',
          }),
        ],
      });
    } catch (error: unknown) {
      logger.error(
        `[Slash:afk] error handling afk for ${userId} in ${guildId}: ${formatErrorMessage(error)}`,
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          embeds: [
            createPlainEmbed({
              description: 'Unable to set your AFK status.',
            }),
          ],
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  },
};
