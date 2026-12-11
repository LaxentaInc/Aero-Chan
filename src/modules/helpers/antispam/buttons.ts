import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  GuildMember,
  MessageActionRowComponentBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import type NodeCache from 'node-cache';
import {
  registerButtonPrefix,
  replySafe,
  savePersistentButton,
} from '../../../handlers/buttonHandler';
import type { ButtonMetadata, ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { getButtonMeta, saveButtons, StoredButtonRecord } from '../GlobalButtonStorage';
import type { AntiSpamSettings } from './config';
import type { SpamPunishmentContext, SpamViolation } from './punishment';

const MODULE_NAME = 'antispam';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

interface AntiSpamInstanceLike {
  getConfig: (guildId: string) => AntiSpamSettings;
  updateConfig: (guildId: string, config: Partial<AntiSpamSettings>) => Promise<boolean>;
  stats: Record<string, number>;
  recentNotifications: NodeCache;
}

type AntiSpamButtonMeta = StoredButtonRecord & {
  targetId?: string;
  punishmentType?: string;
  violations?: SpamViolation[];
  relatedMessages?: { channelId: string; messageId: string }[];
};

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getAntiSpamInstance(): AntiSpamInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('./index') as { default?: AntiSpamInstanceLike } & AntiSpamInstanceLike;
  return mod.default ?? mod;
}

// registers prefix routers for all four antispam alert button prefixes without scanning disk
function init(_client?: ExtendedClient): void {
  const prefixes = [
    'whitelist_spam_user_',
    'unwhitelist_spam_user_',
    'punish_spam_user_',
    'remove_punishment_',
  ];
  for (const prefix of prefixes) {
    registerButtonPrefix(prefix, handleAntiSpamPrefixButton);
  }
  logger.info('[AntiSpam Buttons] registered 4 prefix routers');
}

// writes button metadata to redis (aero:btn:{customId}) and local json fallback
async function registerAndPersist(
  guildId: string,
  customId: string,
  meta: Omit<AntiSpamButtonMeta, 'type'> & { type: string },
): Promise<void> {
  init();
  const now = Date.now();
  const expiresAt = typeof meta.expiresAt === 'number' ? meta.expiresAt : now + TWENTY_FOUR_HOURS_MS;

  const fullMeta: AntiSpamButtonMeta = {
    ...meta,
    customId,
    guildId,
    createdAt: now,
    expiresAt,
  };

  await savePersistentButton({
    customId,
    type: meta.type,
    guildId,
    targetId: meta.targetId,
    relatedMessages: meta.relatedMessages,
    createdAt: now,
    expiresAt,
    data: {
      punishmentType: meta.punishmentType,
      violations: meta.violations,
    },
  });

  saveButtons(MODULE_NAME, guildId, {
    [customId]: fullMeta,
  });
}

// parses antispam customId pattern when redis/json metadata is unavailable
function parseAntiSpamCustomId(
  customId: string,
  guildId: string | null,
): AntiSpamButtonMeta | null {
  const prefixes: { prefix: string; type: string }[] = [
    { prefix: 'whitelist_spam_user_', type: 'whitelist_user' },
    { prefix: 'unwhitelist_spam_user_', type: 'unwhitelist_user' },
    { prefix: 'punish_spam_user_', type: 'punish_user' },
    { prefix: 'remove_punishment_', type: 'remove_punishment' },
  ];
  for (const entry of prefixes) {
    if (customId.startsWith(entry.prefix)) {
      const targetId = customId.slice(entry.prefix.length);
      if (targetId.length > 0 && guildId !== null) {
        return {
          customId,
          type: entry.type,
          targetId,
          guildId,
          createdAt: Date.now(),
          expiresAt: Date.now() + TWENTY_FOUR_HOURS_MS,
        };
      }
    }
  }
  return null;
}

async function handleAntiSpamPrefixButton(
  interaction: ButtonInteraction,
  redisMeta: ButtonMetadata | null,
): Promise<void> {
  let resolvedMeta: AntiSpamButtonMeta | null = null;

  if (redisMeta !== null) {
    const extraData = redisMeta.data ?? {};
    resolvedMeta = {
      customId: redisMeta.customId,
      type: redisMeta.type,
      guildId: redisMeta.guildId,
      targetId: redisMeta.targetId ?? redisMeta.userId,
      relatedMessages: redisMeta.relatedMessages,
      punishmentType:
        typeof extraData.punishmentType === 'string' ? extraData.punishmentType : undefined,
      violations: Array.isArray(extraData.violations)
        ? (extraData.violations as SpamViolation[])
        : undefined,
      createdAt: redisMeta.createdAt,
      expiresAt: redisMeta.expiresAt,
    };
  } else {
    const localMeta = await getButtonMeta(MODULE_NAME, interaction.guildId, interaction.customId);
    if (localMeta !== null) {
      resolvedMeta = localMeta as AntiSpamButtonMeta;
    } else {
      resolvedMeta = parseAntiSpamCustomId(interaction.customId, interaction.guildId);
    }
  }

  if (
    resolvedMeta === null ||
    (typeof resolvedMeta.expiresAt === 'number' && resolvedMeta.expiresAt < Date.now())
  ) {
    await replySafe(interaction, 'This AntiSpam button has expired.');
    return;
  }

  await handleButtonInteraction(interaction, resolvedMeta);
}

async function handleButtonInteraction(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
): Promise<void> {
  try {
    const antiSpam = getAntiSpamInstance();
    const guildId = meta.guildId ?? interaction.guildId;
    if (guildId === null || guildId === undefined || guildId.length === 0) {
      await replySafe(interaction, 'Error: Guild context missing.');
      return;
    }

    const currentConfig = antiSpam.getConfig(guildId);
    const guild: Guild | null =
      interaction.guild ??
      (await interaction.client.guilds.fetch(guildId).catch(() => null));
    if (guild === null) {
      await replySafe(interaction, 'Error: Guild not found.');
      return;
    }

    const member: GuildMember | null =
      guild.members.cache.get(interaction.user.id) ??
      (await guild.members.fetch(interaction.user.id).catch(() => null));
    if (member === null) {
      await replySafe(interaction, 'Error: Member not found or not in guild.');
      return;
    }

    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild);
    if (!authorized) {
      await replySafe(interaction, 'You are not authorized to use this button.');
      return;
    }

    const normalizedMeta: AntiSpamButtonMeta = {
      ...meta,
      guildId,
    };

    if (meta.type === 'whitelist_user') {
      await handleWhitelist(interaction, normalizedMeta, antiSpam, currentConfig);
    } else if (meta.type === 'unwhitelist_user') {
      await handleUnwhitelist(interaction, normalizedMeta, antiSpam, currentConfig);
    } else if (meta.type === 'punish_user') {
      await handlePunish(interaction, normalizedMeta, antiSpam, currentConfig, guild);
    } else if (meta.type === 'remove_punishment') {
      await handleRemovePunishment(interaction, normalizedMeta, guild);
    } else {
      await replySafe(interaction, 'Unknown button action.');
    }
  } catch (err: unknown) {
    logger.error(`[AntiSpam Buttons] interaction failed: ${formatError(err)}`);
    await replySafe(interaction, 'Failed to process button action.');
  }
}

async function handleWhitelist(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
  antiSpam: AntiSpamInstanceLike,
  currentConfig: AntiSpamSettings,
): Promise<void> {
  const targetId = meta.targetId ?? '';
  const guildId = meta.guildId ?? interaction.guildId ?? '';
  if (targetId.length === 0 || guildId.length === 0) {
    await replySafe(interaction, 'Error: Missing target user.');
    return;
  }

  if (currentConfig.trustedUsers.includes(targetId)) {
    await replySafe(interaction, 'User is already whitelisted.');
    return;
  }

  const newTrusted = [...currentConfig.trustedUsers, targetId];
  await antiSpam.updateConfig(guildId, { trustedUsers: newTrusted });
  await replySafe(
    interaction,
    `Successfully whitelisted <@${targetId}>. They are now exempt from AntiSpam checks.`,
  );

  await updateRelatedMessages(interaction, meta, 'Whitelisted', ButtonStyle.Success, true);
}

async function handleUnwhitelist(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
  antiSpam: AntiSpamInstanceLike,
  currentConfig: AntiSpamSettings,
): Promise<void> {
  const targetId = meta.targetId ?? '';
  const guildId = meta.guildId ?? interaction.guildId ?? '';
  if (targetId.length === 0 || guildId.length === 0) {
    await replySafe(interaction, 'Error: Missing target user.');
    return;
  }

  if (!currentConfig.trustedUsers.includes(targetId)) {
    await replySafe(interaction, 'User is not whitelisted.');
    return;
  }

  const newTrusted = currentConfig.trustedUsers.filter((id) => id !== targetId);
  await antiSpam.updateConfig(guildId, { trustedUsers: newTrusted });
  await replySafe(
    interaction,
    `Successfully unwhitelisted <@${targetId}>. They are no longer exempt from AntiSpam checks.`,
  );

  await updateRelatedMessages(interaction, meta, 'Unwhitelisted', ButtonStyle.Danger, false);
}

async function handlePunish(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
  antiSpam: AntiSpamInstanceLike,
  currentConfig: AntiSpamSettings,
  guild: Guild,
): Promise<void> {
  const targetId = meta.targetId ?? '';
  const targetMember = await guild.members.fetch(targetId).catch(() => null);
  if (targetMember === null) {
    await replySafe(interaction, 'User not found in server.');
    return;
  }

  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ ephemeral: true });
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { executePunishment } = require('./punishment') as typeof import('./punishment');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { notifyPunishment } = require('./notification') as typeof import('./notification');

  const violations: SpamViolation[] = meta.violations ?? [
    {
      type: 'manual_warn',
      data: {
        reason: 'Manual Punishment via Button',
        moderator: interaction.user.username,
      },
    },
  ];

  const safeContext: SpamPunishmentContext = {
    guild,
    channel: { id: interaction.channelId },
  };

  await executePunishment(
    safeContext,
    targetMember,
    violations,
    currentConfig,
    antiSpam.stats,
    (ctx, tm, viols, cfg) =>
      notifyPunishment(ctx, tm, viols, cfg, antiSpam.recentNotifications),
  );

  await interaction.editReply({
    content: `Punishment command executed on <@${targetId}>.`,
  });

  await updateRelatedMessages(interaction, meta, 'Punished', ButtonStyle.Danger, false);
}

async function handleRemovePunishment(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
  guild: Guild,
): Promise<void> {
  const targetId = meta.targetId ?? '';
  const targetMember = await guild.members.fetch(targetId).catch(() => null);

  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ ephemeral: true });
  }

  let actionTaken = '';
  try {
    if (meta.punishmentType === 'timeout') {
      if (targetMember !== null) {
        if (targetMember.isCommunicationDisabled()) {
          await targetMember.timeout(null, `Punishment removed by ${interaction.user.username}`);
          actionTaken = 'Timeout Removed';
        } else {
          actionTaken = 'User was not timed out';
        }
      } else {
        actionTaken = 'User not found';
      }
    } else if (meta.punishmentType === 'ban') {
      try {
        await guild.members.unban(targetId, `Punishment removed by ${interaction.user.username}`);
        actionTaken = 'Unbanned';
      } catch (unbanErr: unknown) {
        logger.warn(`[AntiSpam Buttons] unban failed for ${targetId}: ${formatError(unbanErr)}`);
        actionTaken = 'Failed to unban (User might not be banned)';
      }
    } else if (meta.punishmentType === 'kick') {
      actionTaken = 'Kick cannot be undone';
    } else if (targetMember !== null && targetMember.isCommunicationDisabled()) {
      await targetMember.timeout(null, `Punishment removed by ${interaction.user.username}`);
      actionTaken = 'Timeout Removed';
    } else {
      actionTaken = 'No active punishment found';
    }
  } catch (err: unknown) {
    actionTaken = `Error: ${formatError(err)}`;
  }

  await interaction.editReply({
    content: `${actionTaken} for <@${targetId}>`,
  });

  await updateRelatedMessages(interaction, meta, 'Punishment Removed', ButtonStyle.Secondary, false);
}

async function updateRelatedMessages(
  interaction: ButtonInteraction,
  meta: AntiSpamButtonMeta,
  label: string,
  style: ButtonStyle,
  disableAll: boolean,
): Promise<void> {
  const relatedMessages = [...(meta.relatedMessages ?? [])];
  if (!relatedMessages.some((m) => m.messageId === interaction.message.id)) {
    relatedMessages.push({
      channelId: interaction.channelId,
      messageId: interaction.message.id,
    });
  }

  await Promise.all(
    relatedMessages.map(async (info) => {
      try {
        const channel =
          interaction.client.channels.cache.get(info.channelId) ??
          (await interaction.client.channels.fetch(info.channelId).catch(() => null));
        if (channel === null || !('messages' in channel)) return;
        const msg = await channel.messages.fetch(info.messageId).catch(() => null);
        if (msg === null) return;

        const updatedRows = msg.components.map((row) => {
          const newRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
          if (!('components' in row) || !Array.isArray(row.components)) return newRow;
          const newButtons = row.components.map((component) => {
            const btn = ButtonBuilder.from(
              component as unknown as Parameters<typeof ButtonBuilder.from>[0],
            );
            if (disableAll) {
              btn.setDisabled(true);
            }
            if ('customId' in component && component.customId === interaction.customId) {
              btn.setDisabled(true);
              btn.setLabel(label);
              btn.setStyle(style);
            }
            return btn;
          });
          return newRow.addComponents(newButtons);
        });

        const baseEmbed = msg.embeds[0];
        const embeds = baseEmbed !== undefined ? [EmbedBuilder.from(baseEmbed)] : [];
        if (embeds[0] !== undefined) {
          // leave embed color unset per r6 plain embed convention
          const alreadyUpdated = embeds[0].data.fields?.some(
            (f) => f.name.includes('ACTION UPDATE'),
          );
          if (alreadyUpdated !== true) {
            embeds[0].addFields({
              name: 'ACTION UPDATE',
              value: `**${label}** by <@${interaction.user.id}>`,
              inline: false,
            });
          }
        }

        await msg.edit({
          embeds,
          components: updatedRows,
        });
      } catch (e: unknown) {
        logger.error(
          `[AntiSpam Buttons] failed to update message ${info.messageId}: ${formatError(e)}`,
        );
      }
    }),
  );
}

export { init, registerAndPersist, handleAntiSpamPrefixButton };
export default {
  init,
  registerAndPersist,
  handleAntiSpamPrefixButton,
};
