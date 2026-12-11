import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  MessageActionRowComponentBuilder,
} from 'discord.js';
import {
  registerButtonPrefix,
  replySafe,
  savePersistentButton,
} from '../../../handlers/buttonHandler';
import type { ButtonMetadata } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { getButtonMeta, saveButtons, StoredButtonRecord } from '../GlobalButtonStorage';
import type { AMASettings } from './config';
import { isTrustedUser } from './detection';

const MODULE_NAME = 'ama';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

interface AMAInstanceLike {
  getConfig: (guildId: string) => AMASettings;
  updateConfig: (guildId: string, config: Partial<AMASettings>) => Promise<boolean>;
}

type AMAButtonMeta = StoredButtonRecord & {
  targetId?: string;
  relatedMessages?: { channelId: string; messageId: string }[];
};

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getAMAInstance(): AMAInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('./index') as { default?: AMAInstanceLike } & AMAInstanceLike;
  return mod.default ?? mod;
}

// registers the single 'ama_whitelist_' prefix router with buttonHandler without scanning disk
function init(): void {
  registerButtonPrefix('ama_whitelist_', handleAMAPrefixButton);
  logger.info('[AMA Buttons] registered ama_whitelist_ prefix router');
}

// writes button metadata with meta.guildId explicitly set to redis and local json fallback
async function registerAndPersist(
  guildId: string,
  customId: string,
  meta: Omit<AMAButtonMeta, 'type'> & { type: string },
): Promise<void> {
  init();
  const now = Date.now();
  const expiresAt = typeof meta.expiresAt === 'number' ? meta.expiresAt : now + TWENTY_FOUR_HOURS_MS;

  const fullMeta: AMAButtonMeta = {
    ...meta,
    customId,
    guildId,
    module: MODULE_NAME,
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
  });

  saveButtons(MODULE_NAME, guildId, {
    [customId]: fullMeta,
  });
}

function parseAMACustomId(customId: string, guildId: string | null): AMAButtonMeta | null {
  if (!customId.startsWith('ama_whitelist_') || guildId === null) return null;
  const targetId = customId.slice('ama_whitelist_'.length);
  if (targetId.length === 0) return null;
  const now = Date.now();
  return {
    customId,
    type: 'whitelist_user',
    targetId,
    guildId,
    createdAt: now,
    expiresAt: now + TWENTY_FOUR_HOURS_MS,
  };
}

async function handleAMAPrefixButton(
  interaction: ButtonInteraction,
  redisMeta: ButtonMetadata | null,
): Promise<void> {
  let resolvedMeta: AMAButtonMeta | null;

  if (redisMeta !== null) {
    resolvedMeta = {
      customId: redisMeta.customId,
      type: redisMeta.type,
      guildId: redisMeta.guildId,
      targetId: redisMeta.targetId ?? redisMeta.userId,
      relatedMessages: redisMeta.relatedMessages,
      createdAt: redisMeta.createdAt,
      expiresAt: redisMeta.expiresAt,
    };
  } else {
    const localMeta = await getButtonMeta(MODULE_NAME, interaction.guildId, interaction.customId);
    if (localMeta !== null) {
      resolvedMeta = localMeta;
    } else {
      resolvedMeta = parseAMACustomId(interaction.customId, interaction.guildId);
    }
  }

  if (
    resolvedMeta === null ||
    (typeof resolvedMeta.expiresAt === 'number' && resolvedMeta.expiresAt < Date.now())
  ) {
    await replySafe(interaction, 'This AMA alert button has expired.');
    return;
  }

  await handleButtonInteraction(interaction, resolvedMeta);
}

async function handleButtonInteraction(
  interaction: ButtonInteraction,
  meta: AMAButtonMeta,
): Promise<void> {
  try {
    const amaModule = getAMAInstance();
    const rawGuildId =
      typeof meta.guildId === 'string' && meta.guildId.length > 0
        ? meta.guildId
        : interaction.guildId;
    if (typeof rawGuildId !== 'string' || rawGuildId.length === 0) {
      await replySafe(interaction, 'Error: Guild context missing.');
      return;
    }
    const guildId: string = rawGuildId;

    const guild: Guild | null =
      interaction.guild ??
      (await interaction.client.guilds.fetch(guildId).catch(() => null));
    if (guild === null) {
      await replySafe(interaction, 'Error: Guild not found.');
      return;
    }

    const currentConfig = amaModule.getConfig(guildId);
    const authorized = isTrustedUser(interaction.user, guild, currentConfig);
    if (!authorized) {
      await replySafe(interaction, 'You are not authorized to use this button.');
      return;
    }

    const normalizedMeta: AMAButtonMeta = {
      ...meta,
      guildId,
    };

    if (meta.type === 'whitelist_user') {
      await handleWhitelist(interaction, normalizedMeta, amaModule, currentConfig);
    } else {
      await replySafe(interaction, 'Unknown button action.');
    }
  } catch (err: unknown) {
    logger.error(`[AMA Buttons] interaction failed: ${formatError(err)}`);
    await replySafe(interaction, 'Failed to process button action.');
  }
}

async function handleWhitelist(
  interaction: ButtonInteraction,
  meta: AMAButtonMeta,
  amaModule: AMAInstanceLike,
  currentConfig: AMASettings,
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
  await amaModule.updateConfig(guildId, { trustedUsers: newTrusted });
  await replySafe(
    interaction,
    `Successfully whitelisted <@${targetId}>. They are now exempt from Mass Action checks.`,
  );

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
            btn.setDisabled(true);
            if ('customId' in component && component.customId === interaction.customId) {
              btn.setLabel('Whitelisted');
              btn.setStyle(ButtonStyle.Success);
            }
            return btn;
          });
          return newRow.addComponents(newButtons);
        });

        if (msg.embeds.length > 0) {
          const embed = EmbedBuilder.from(msg.embeds[0]);
          const alreadyUpdated = embed.data.fields?.some(
            (f) => f.name.includes('ACTION UPDATE'),
          );
          if (alreadyUpdated !== true) {
            embed.addFields({
              name: 'ACTION UPDATE',
              value: `**User Whitelisted** by ${interaction.user.username}`,
              inline: false,
            });
          }
          await msg.edit({
            embeds: [embed],
            components: updatedRows,
          });
        } else {
          await msg.edit({
            components: updatedRows,
          });
        }
      } catch (e: unknown) {
        logger.error(`[AMA Buttons] failed updating message ${info.messageId}: ${formatError(e)}`);
      }
    }),
  );
}

export { init, registerAndPersist, handleAMAPrefixButton };
export default {
  init,
  registerAndPersist,
  handleAMAPrefixButton,
};
