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
import type { ButtonMetadata, ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { getButtonMeta, saveButtons, StoredButtonRecord } from '../GlobalButtonStorage';
import { BotProtectionSettings, isTrustedUser } from './config';

const MODULE_NAME = 'bot-protection';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

interface BotProtectionInstanceLike {
  getConfig: (guildId: string) => BotProtectionSettings;
  updateConfig: (guildId: string, config: Partial<BotProtectionSettings>) => Promise<boolean>;
}

type BotProtectionButtonMeta = StoredButtonRecord & {
  targetId?: string;
  memberId?: string;
  strippedPermissions?: {
    success?: boolean;
    strippedRoles?: { name: string; id: string; permissions: unknown; managed?: boolean; stripped?: boolean }[];
  };
  relatedMessages?: { channelId: string; messageId: string }[];
};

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

function getBotProtectionInstance(): BotProtectionInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('./index') as { default?: BotProtectionInstanceLike } & BotProtectionInstanceLike;
  return mod.default ?? mod;
}

// registers whitelist_bot_ and restore_perms_ prefix routers without boot-time directory scans
function init(_client?: ExtendedClient): void {
  registerButtonPrefix('whitelist_bot_', handleBotProtectionPrefixButton);
  registerButtonPrefix('restore_perms_', handleBotProtectionPrefixButton);
  logger.info('[BotProtection Buttons] registered 2 prefix routers');
}

async function registerAndPersist(
  guildId: string,
  customId: string,
  meta: Omit<BotProtectionButtonMeta, 'type'> & { type: string },
): Promise<void> {
  init();
  const now = Date.now();
  const expiresAt = typeof meta.expiresAt === 'number' ? meta.expiresAt : now + TWENTY_FOUR_HOURS_MS;

  const fullMeta: BotProtectionButtonMeta = {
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
    botId: meta.targetId,
    relatedMessages: meta.relatedMessages,
    createdAt: now,
    expiresAt,
    data: {
      memberId: meta.memberId,
      strippedPermissions: meta.strippedPermissions,
    },
  });

  saveButtons(MODULE_NAME, guildId, {
    [customId]: fullMeta,
  });
}

function parseBotProtectionCustomId(
  customId: string,
  guildId: string | null,
): BotProtectionButtonMeta | null {
  if (guildId === null) return null;
  const now = Date.now();
  if (customId.startsWith('whitelist_bot_')) {
    const targetId = customId.slice('whitelist_bot_'.length);
    if (targetId.length > 0) {
      return {
        customId,
        type: 'whitelist_bot',
        targetId,
        guildId,
        createdAt: now,
        expiresAt: now + TWENTY_FOUR_HOURS_MS,
      };
    }
  }
  if (customId.startsWith('restore_perms_')) {
    const targetId = customId.slice('restore_perms_'.length);
    if (targetId.length > 0) {
      return {
        customId,
        type: 'restore_perms',
        targetId,
        memberId: targetId,
        guildId,
        createdAt: now,
        expiresAt: now + TWENTY_FOUR_HOURS_MS,
      };
    }
  }
  return null;
}

async function handleBotProtectionPrefixButton(
  interaction: ButtonInteraction,
  redisMeta: ButtonMetadata | null,
): Promise<void> {
  let resolvedMeta: BotProtectionButtonMeta | null = null;

  if (redisMeta !== null) {
    const extra = redisMeta.data ?? {};
    resolvedMeta = {
      customId: redisMeta.customId,
      type: redisMeta.type,
      guildId: redisMeta.guildId,
      targetId: redisMeta.targetId ?? redisMeta.botId,
      memberId: typeof extra.memberId === 'string' ? extra.memberId : undefined,
      strippedPermissions:
        typeof extra.strippedPermissions === 'object' && extra.strippedPermissions !== null
          ? (extra.strippedPermissions as BotProtectionButtonMeta['strippedPermissions'])
          : undefined,
      relatedMessages: redisMeta.relatedMessages,
      createdAt: redisMeta.createdAt,
      expiresAt: redisMeta.expiresAt,
    };
  } else {
    const localMeta = await getButtonMeta(MODULE_NAME, interaction.guildId, interaction.customId);
    if (localMeta !== null) {
      resolvedMeta = localMeta as BotProtectionButtonMeta;
    } else {
      resolvedMeta = parseBotProtectionCustomId(interaction.customId, interaction.guildId);
    }
  }

  if (
    resolvedMeta === null ||
    (typeof resolvedMeta.expiresAt === 'number' && resolvedMeta.expiresAt < Date.now())
  ) {
    await replySafe(interaction, 'This Bot Protection button has expired.');
    return;
  }

  await handleButtonInteraction(interaction, resolvedMeta);
}

async function handleButtonInteraction(
  interaction: ButtonInteraction,
  meta: BotProtectionButtonMeta,
): Promise<void> {
  try {
    const botProtection = getBotProtectionInstance();
    const guildId = meta.guildId ?? interaction.guildId;
    if (guildId === null || guildId === undefined || guildId.length === 0) {
      await replySafe(interaction, 'Error: Guild context missing.');
      return;
    }

    const guild: Guild | null =
      interaction.guild ??
      (await interaction.client.guilds.fetch(guildId).catch(() => null));
    if (guild === null) {
      await replySafe(interaction, 'Error: Guild not found.');
      return;
    }

    const currentConfig = botProtection.getConfig(guildId);
    const authorized = isTrustedUser(interaction.user, guild, currentConfig);
    if (!authorized) {
      await replySafe(interaction, 'You are not authorized to use this button.');
      return;
    }

    const normalizedMeta: BotProtectionButtonMeta = {
      ...meta,
      guildId,
    };

    if (meta.type === 'whitelist_bot') {
      await handleWhitelist(interaction, normalizedMeta, botProtection, currentConfig);
    } else if (meta.type === 'restore_perms') {
      await handleRestorePerms(interaction, normalizedMeta);
    } else {
      await replySafe(interaction, 'Unknown button action.');
    }
  } catch (err: unknown) {
    logger.error(`[BotProtection Buttons] interaction failed: ${formatError(err)}`);
    await replySafe(interaction, 'Failed to process button action.');
  }
}

async function handleWhitelist(
  interaction: ButtonInteraction,
  meta: BotProtectionButtonMeta,
  botProtection: BotProtectionInstanceLike,
  currentConfig: BotProtectionSettings,
): Promise<void> {
  const targetId = meta.targetId ?? '';
  const guildId = meta.guildId ?? interaction.guildId ?? '';
  if (targetId.length === 0 || guildId.length === 0) {
    await replySafe(interaction, 'Error: Missing bot ID.');
    return;
  }

  const existingBots = Array.from(
    new Set([
      ...(currentConfig.whitelistedBots ?? []),
      ...(currentConfig.whitlistedBots ?? []),
    ]),
  );

  if (existingBots.includes(targetId)) {
    await replySafe(interaction, 'Bot is already whitelisted.');
    return;
  }

  existingBots.push(targetId);
  await botProtection.updateConfig(guildId, { whitelistedBots: existingBots });
  await replySafe(
    interaction,
    `Successfully whitelisted <@${targetId}>. You can re-invite it safely.`,
  );

  try {
    const msg = interaction.message;
    const newRows = msg.components.map((row) => {
      const newRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
      if (!('components' in row) || !Array.isArray(row.components)) return newRow;
      row.components.forEach((comp) => {
        const btn = ButtonBuilder.from(
          comp as unknown as Parameters<typeof ButtonBuilder.from>[0],
        );
        if ('customId' in comp && comp.customId === interaction.customId) {
          btn.setDisabled(true);
          btn.setLabel('Whitelisted');
          btn.setStyle(ButtonStyle.Success);
        }
        newRow.addComponents(btn);
      });
      return newRow;
    });
    await msg.edit({ components: newRows });
  } catch (e: unknown) {
    logger.warn(`[BotProtection Buttons] failed disabling whitelist button: ${formatError(e)}`);
  }
}

async function handleRestorePerms(
  interaction: ButtonInteraction,
  meta: BotProtectionButtonMeta,
): Promise<void> {
  const memberId = meta.memberId ?? meta.targetId ?? '';
  const strippedPermissions = meta.strippedPermissions;
  const relatedMessages = [...(meta.relatedMessages ?? [])];
  const guildId = meta.guildId ?? interaction.guildId ?? '';

  if (strippedPermissions === undefined) {
    await replySafe(interaction, 'Error: Missing permission data in button metadata.');
    return;
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { restoreBotPermissions } = require('./permissions') as typeof import('./permissions');

  const guild =
    interaction.guild ??
    (guildId.length > 0 ? interaction.client.guilds.cache.get(guildId) ?? null : null);
  if (guild === null) {
    await replySafe(interaction, 'Guild not found.');
    return;
  }

  const member = await guild.members.fetch(memberId).catch(() => null);
  if (member === null) {
    await replySafe(interaction, 'Bot is no longer in the server.');
    return;
  }

  const result = await restoreBotPermissions(member, strippedPermissions);
  if (result.success) {
    const restorer = interaction.user;
    const successEmbedUpdate = (oldEmbed: EmbedBuilder | (typeof interaction.message.embeds)[0]): EmbedBuilder => {
      const embed = EmbedBuilder.from(oldEmbed);
      // leave embed color unset per r6 plain embed convention
      embed.addFields({
        name: 'ACTION UPDATE',
        value: `**Permissions Restored** by ${restorer.username}`,
        inline: false,
      });
      return embed;
    };

    const successRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('restored_done')
        .setLabel(`Restored by ${restorer.username}`)
        .setStyle(ButtonStyle.Success)
        .setDisabled(true),
    );

    const updatePromises = relatedMessages.map(async (info) => {
      try {
        const channel = await interaction.client.channels.fetch(info.channelId).catch(() => null);
        if (channel !== null && 'messages' in channel) {
          const msg = await channel.messages.fetch(info.messageId).catch(() => null);
          if (msg !== null) {
            const baseEmbed = msg.embeds[0];
            await msg.edit({
              embeds: baseEmbed !== undefined ? [successEmbedUpdate(baseEmbed)] : [],
              components: [successRow],
            });
          }
        }
      } catch (err: unknown) {
        const code = getDiscordErrorCode(err);
        if (code === 50001 || code === 10008) {
          logger.warn(
            `[BotProtection Buttons] skipped updating related message ${info.messageId} (code ${String(code)}): ${formatError(err)}`,
          );
        } else {
          logger.error(
            `[BotProtection Buttons] failed updating related message ${info.messageId}: ${formatError(err)}`,
          );
        }
      }
    });

    if (!relatedMessages.some((m) => m.messageId === interaction.message.id)) {
      const baseEmbed = interaction.message.embeds[0];
      updatePromises.push(
        interaction.message
          .edit({
            embeds: baseEmbed !== undefined ? [successEmbedUpdate(baseEmbed)] : [],
            components: [successRow],
          })
          .then(() => undefined)
          .catch((err: unknown) => {
            logger.warn(
              `[BotProtection Buttons] failed updating interaction message: ${formatError(err)}`,
            );
          }),
      );
    }

    await Promise.all(updatePromises);
    await replySafe(
      interaction,
      `Permissions restored. Synced across ${String(relatedMessages.length)} notification(s).`,
    );
  } else {
    // use replySafe instead of unguarded followUp so first reply never crashes
    await replySafe(
      interaction,
      `Failed to restore permissions:\n${result.errors.join('\n')}`,
    );
  }
}

export { init, registerAndPersist, handleBotProtectionPrefixButton };
export default {
  init,
  registerAndPersist,
  handleBotProtectionPrefixButton,
};
