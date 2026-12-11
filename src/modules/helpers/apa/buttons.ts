import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  GuildMember,
  MessageActionRowComponentBuilder,
  User,
} from 'discord.js';
import {
  registerButtonPrefix,
  replySafe,
  savePersistentButton,
} from '../../../handlers/buttonHandler';
import type { ButtonMetadata } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { APASettings } from './config';
import { isTrusted } from './detection';
import { restoreRolePermissions } from './neutralize';
import { restoreUserRoles, stripDangerousRoles } from './punishment';
import {
  APAButtonRecord,
  BUTTON_EXPIRY_MS,
  loadButtons,
  persistButtons,
} from './storage';

interface APAInstanceLike {
  getConfig?: (guildId: string) => APASettings;
  updateConfig?: (guildId: string, config: Partial<APASettings>) => Promise<boolean>;
}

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

// lazily resolves and unwraps the apa singleton so commonjs default wrapper never hides methods
function getAPAInstance(): APAInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('../../APA') as { default?: APAInstanceLike } & APAInstanceLike;
  return mod.default ?? mod;
}

async function disableButtonsOnMessage(
  interaction: ButtonInteraction,
  disableAll = true,
): Promise<void> {
  try {
    const msg = interaction.message;
    if (!Array.isArray(msg.components) || msg.components.length === 0) return;
    const updatedRows = msg.components.map((row) => {
      const newRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
      if (!('components' in row) || !Array.isArray(row.components)) return newRow;
      const newButtons = row.components.map((component) => {
        const btn = ButtonBuilder.from(
          component as unknown as Parameters<typeof ButtonBuilder.from>[0],
        );
        if (disableAll || ('customId' in component && component.customId === interaction.customId)) {
          btn.setDisabled(true);
        }
        return btn;
      });
      return newRow.addComponents(newButtons);
    });
    await msg.edit({ components: updatedRows });
  } catch (err: unknown) {
    const code = getDiscordErrorCode(err);
    if (code === 50001 || code === 10008) {
      logger.warn(`[APA] skipped button disable edit (code ${String(code)}): ${formatError(err)}`);
      return;
    }
    logger.error(`[APA] failed to disable buttons: ${formatError(err)}`);
  }
}

// registers the single 'apa_' prefix router with buttonHandler instead of scanning disk at boot
function registerStoredButtons(): Promise<void> {
  registerButtonPrefix('apa_', handleAPAPrefixButton);
  logger.info('[APA] registered apa_ button prefix router');
  return Promise.resolve();
}

function buildOwnerActionRow(
  executor: User | GuildMember,
  roleId: string,
  wasRoleNeutralized: boolean,
): {
  row: ActionRowBuilder<MessageActionRowComponentBuilder>;
  whitelistId: string;
  restoreUserRolesId: string;
  restoreRolePermsId: string;
} {
  const whitelistId = `apa_whitelist_${executor.id}`;
  const restoreUserRolesId = `apa_restore_user_${executor.id}`;
  const restoreRolePermsId = `apa_restore_role_${roleId}`;
  const buttons: ButtonBuilder[] = [
    new ButtonBuilder()
      .setCustomId(whitelistId)
      .setLabel('Whitelist User')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(restoreUserRolesId)
      .setLabel('Restore User Roles')
      .setStyle(ButtonStyle.Primary),
  ];
  if (wasRoleNeutralized) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(restoreRolePermsId)
        .setLabel('Restore Role Perms')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return {
    row: new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(buttons),
    whitelistId,
    restoreUserRolesId,
    restoreRolePermsId,
  };
}

function buildWhitelistedActionRow(executor: User | GuildMember): {
  row: ActionRowBuilder<MessageActionRowComponentBuilder>;
  unWhitelistId: string;
  stripId: string;
  kickId: string;
  banId: string;
} {
  const unWhitelistId = `apa_unwhitelist_${executor.id}`;
  const stripId = `apa_strip_${executor.id}`;
  const kickId = `apa_kick_${executor.id}`;
  const banId = `apa_ban_${executor.id}`;
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(unWhitelistId)
      .setLabel('Unwhitelist')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(stripId)
      .setLabel('Strip Roles')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(kickId)
      .setLabel('Kick')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(banId)
      .setLabel('Ban')
      .setStyle(ButtonStyle.Danger),
  );
  return {
    row,
    unWhitelistId,
    stripId,
    kickId,
    banId,
  };
}

// writes button metadata to redis and local json while preserving relatedMessages
async function registerAndPersistButtons(
  guildId: string,
  buttonMetas: APAButtonRecord[],
): Promise<void> {
  registerButtonPrefix('apa_', handleAPAPrefixButton);
  const now = Date.now();

  for (const item of buttonMetas) {
    if (item.customId === undefined || item.customId.length === 0) continue;
    const redisPayload: ButtonMetadata = {
      customId: item.customId,
      type: item.type,
      guildId: item.guildId || guildId,
      userId: item.userId ?? undefined,
      roleId: item.roleId ?? undefined,
      ownerId: item.ownerId ?? null,
      relatedMessages: item.relatedMessages,
      createdAt: item.createdAt ?? now,
      expiresAt: item.expiresAt ?? now + BUTTON_EXPIRY_MS,
    };
    await savePersistentButton(redisPayload);
  }

  persistButtons(guildId, buttonMetas);
}

function parseAPACustomId(customId: string, guildId: string | null): APAButtonRecord | null {
  if (guildId === null) return null;
  const now = Date.now();

  const roleMatch = /^apa_restore_role_(\d+)$/.exec(customId);
  if (roleMatch !== null) {
    return {
      customId,
      type: 'restore_role',
      roleId: roleMatch[1],
      guildId,
      createdAt: now,
      expiresAt: now + BUTTON_EXPIRY_MS,
    };
  }

  const userRestoreMatch = /^apa_restore_user_(\d+)$/.exec(customId);
  if (userRestoreMatch !== null) {
    return {
      customId,
      type: 'restore_user',
      userId: userRestoreMatch[1],
      guildId,
      createdAt: now,
      expiresAt: now + BUTTON_EXPIRY_MS,
    };
  }

  const userActionMatch = /^apa_(whitelist|unwhitelist|strip|kick|ban)_(\d+)$/.exec(customId);
  if (userActionMatch !== null) {
    return {
      customId,
      type: userActionMatch[1],
      userId: userActionMatch[2],
      guildId,
      createdAt: now,
      expiresAt: now + BUTTON_EXPIRY_MS,
    };
  }

  return null;
}

async function handleAPAPrefixButton(
  interaction: ButtonInteraction,
  redisMeta: ButtonMetadata | null,
): Promise<void> {
  let resolvedMeta: APAButtonRecord | null =
    redisMeta !== null
      ? {
          customId: redisMeta.customId,
          type: redisMeta.type,
          userId: redisMeta.userId ?? null,
          roleId: redisMeta.roleId ?? null,
          guildId: redisMeta.guildId,
          ownerId: redisMeta.ownerId ?? null,
          relatedMessages: redisMeta.relatedMessages,
          createdAt: redisMeta.createdAt,
          expiresAt: redisMeta.expiresAt,
        }
      : null;

  if (resolvedMeta === null && interaction.guildId !== null) {
    const localButtons = loadButtons(interaction.guildId);
    const localMatch = localButtons[interaction.customId];
    if (localMatch !== undefined) {
      resolvedMeta = {
        ...localMatch,
        guildId: localMatch.guildId.length > 0 ? localMatch.guildId : interaction.guildId,
      };
    }
  }

  if (resolvedMeta === null && interaction.guildId !== null) {
    resolvedMeta = parseAPACustomId(interaction.customId, interaction.guildId);
  }

  if (
    resolvedMeta === null ||
    (typeof resolvedMeta.expiresAt === 'number' && resolvedMeta.expiresAt < Date.now())
  ) {
    await disableButtonsOnMessage(interaction, true);
    await replySafe(interaction, 'This APA alert button has expired.');
    return;
  }

  await handleButtonAction(interaction, resolvedMeta);
}

async function handleButtonAction(
  interaction: ButtonInteraction,
  meta: APAButtonRecord,
): Promise<void> {
  const client = interaction.client;
  const metaGuildId = meta.guildId;

  let guild: Guild | null = interaction.guild;
  if (guild === null && metaGuildId.length > 0) {
    guild =
      client.guilds.cache.get(metaGuildId) ??
      (await client.guilds.fetch(metaGuildId).catch(() => null));
  }

  if (guild === null) {
    logger.warn(`[APA] button action without guild context for "${interaction.customId}"`);
    await disableButtonsOnMessage(interaction, true);
    await replySafe(
      interaction,
      'Unable to resolve server context for this APA button. It may be expired.',
    );
    return;
  }

  const targetUserId = meta.userId ?? null;
  const targetRoleId = meta.roleId ?? null;
  const actionType = meta.type;

  let apaInstance: APAInstanceLike | null;
  try {
    apaInstance = getAPAInstance();
  } catch (err: unknown) {
    logger.warn(`[APA] failed loading APA singleton in button handler: ${formatError(err)}`);
    apaInstance = null;
  }

  const guildId = guild.id;
  const currentConfig: Partial<APASettings> = apaInstance?.getConfig?.(guildId) ?? {
    trustedUsers: [],
    trustedRoles: [],
    whitelistedUsers: [],
  };

  const executorMember =
    guild.members.cache.get(interaction.user.id) ??
    (await guild.members.fetch(interaction.user.id).catch(() => null));

  const isOwner =
    interaction.user.id === guild.ownerId ||
    (meta.ownerId !== null && meta.ownerId !== undefined && interaction.user.id === meta.ownerId);

  if (executorMember === null && !isOwner) {
    await replySafe(interaction, 'You are not allowed to use APA owner controls.');
    return;
  }

  if (executorMember !== null && !isOwner && !isTrusted(interaction.user, guild, currentConfig)) {
    await replySafe(interaction, 'You are not allowed to use APA owner controls.');
    return;
  }

  try {
    const targetUser =
      targetUserId !== null && targetUserId.length > 0
        ? await client.users.fetch(targetUserId).catch(() => null)
        : null;
    const targetMember =
      targetUserId !== null && targetUserId.length > 0
        ? await guild.members.fetch(targetUserId).catch(() => null)
        : null;

    if (actionType === 'whitelist' && targetUserId !== null) {
      const list = Array.isArray(currentConfig.whitelistedUsers)
        ? [...currentConfig.whitelistedUsers]
        : [];
      if (!list.includes(targetUserId)) {
        list.push(targetUserId);
      }
      if (apaInstance?.updateConfig !== undefined) {
        await apaInstance.updateConfig(guildId, { whitelistedUsers: list });
      }
      await replySafe(
        interaction,
        `**${targetUser?.username ?? targetUserId}** has been whitelisted for APA.`,
      );
    } else if (actionType === 'unwhitelist' && targetUserId !== null) {
      const list = Array.isArray(currentConfig.whitelistedUsers)
        ? currentConfig.whitelistedUsers
        : [];
      const filtered = list.filter((id) => id !== targetUserId);
      if (apaInstance?.updateConfig !== undefined) {
        await apaInstance.updateConfig(guildId, { whitelistedUsers: filtered });
      }
      await replySafe(
        interaction,
        `**${targetUser?.username ?? targetUserId}** has been removed from the APA whitelist.`,
      );
    } else if (actionType === 'restore_user' && targetUserId !== null) {
      const result = await restoreUserRoles(guild, targetUserId);
      if (result.success) {
        await replySafe(
          interaction,
          `Restored **${String(result.restoredCount)}** role(s) to ${targetUser?.username ?? targetUserId}.`,
        );
      } else {
        await replySafe(
          interaction,
          `Could not restore roles: ${result.errors.join('\n') || 'No stored data'}`,
        );
      }
    } else if (actionType === 'restore_role' && targetRoleId !== null) {
      const result = await restoreRolePermissions(guild, targetRoleId);
      if (result.success) {
        await replySafe(
          interaction,
          `Restored permissions for role **${result.roleName ?? targetRoleId}**.`,
        );
      } else {
        await replySafe(
          interaction,
          `Could not restore role permissions: ${result.reason ?? 'Unknown reason'}`,
        );
      }
    } else if (actionType === 'strip' && targetMember !== null && targetUser !== null) {
      const result = await stripDangerousRoles(guild, targetUser, targetMember);
      await replySafe(
        interaction,
        result.success
          ? `Stripped **${String(result.count)}** dangerous role(s) from ${targetUser.username}.`
          : `Could not strip roles: ${result.reason ?? 'Unknown reason'}`,
      );
    } else if (actionType === 'kick' && targetMember !== null) {
      await targetMember.kick('APA: Owner action via button');
      await replySafe(
        interaction,
        `Kicked **${targetUser?.username ?? targetUserId ?? 'user'}** from the server.`,
      );
    } else if (actionType === 'ban' && targetMember !== null) {
      await targetMember.ban({ reason: 'APA: Owner action via button' });
      await replySafe(
        interaction,
        `Banned **${targetUser?.username ?? targetUserId ?? 'user'}** from the server.`,
      );
    } else if (
      (actionType === 'kick' || actionType === 'ban' || actionType === 'strip') &&
      targetMember === null
    ) {
      await replySafe(interaction, 'The target user is no longer in the server.');
      return;
    } else {
      await replySafe(interaction, 'Unknown or incomplete APA button action.');
      return;
    }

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
                value: `**Action (${actionType}) taken** by ${interaction.user.username}`,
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
          logger.error(
            `[APA] failed to update related message ${info.messageId}: ${formatError(e)}`,
          );
        }
      }),
    );
  } catch (err: unknown) {
    logger.error(`[APA] button action "${actionType}" failed: ${formatError(err)}`);
    await replySafe(interaction, `Failed to process APA button action: ${formatError(err)}`);
  }
}

export {
  buildOwnerActionRow,
  buildWhitelistedActionRow,
  registerStoredButtons,
  registerAndPersistButtons,
  handleButtonAction,
  handleAPAPrefixButton,
};
export default {
  buildOwnerActionRow,
  buildWhitelistedActionRow,
  registerStoredButtons,
  registerAndPersistButtons,
  handleButtonAction,
  handleAPAPrefixButton,
};
