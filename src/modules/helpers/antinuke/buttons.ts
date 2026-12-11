import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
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
import { isTrusted } from './detection';
import { restoreUserPermissions, stripDangerousRoles } from './punishment';
import { AntiNukeButtonRecord, loadButtons, saveButtons } from './storage';

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

interface AntiNukeInstanceLike {
  getConfig: (guildId: string) => {
    whitelistedUsers?: string[];
    trustedUsers?: string[];
    trustedRoles?: string[];
    [key: string]: unknown;
  };
  updateConfig: (guildId: string, config: Record<string, unknown>) => Promise<boolean>;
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

// lazily resolves and unwraps the antinuke singleton to avoid circular import ordering bugs
function getAntiNukeInstance(): AntiNukeInstanceLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('../../AntiNuke') as { default?: AntiNukeInstanceLike } & AntiNukeInstanceLike;
  return mod.default ?? mod;
}

// disables clicked or expired buttons on the alert message without swallowing unexpected errors
async function disableButtonOnMessage(
  interaction: ButtonInteraction,
  disableAll = false,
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
      logger.warn(`[AntiNuke] skipped button disable edit (code ${String(code)}): ${formatError(err)}`);
      return;
    }
    logger.error(`[AntiNuke] failed to disable button: ${formatError(err)}`);
  }
}

// registers the single 'antinuke_' prefix router with buttonHandler instead of scanning 339 json files at boot
function registerStoredButtons(): Promise<void> {
  registerButtonPrefix('antinuke_', handleAntiNukePrefixButton);
  logger.info('[AntiNuke] registered antinuke_ button prefix router');
  return Promise.resolve();
}

// builds owner action buttons for untrusted user antinuke alerts
function buildOwnerActionRow(executor: User | GuildMember): {
  row: ActionRowBuilder<MessageActionRowComponentBuilder>;
  whitelistId: string;
  restoreId: string;
} {
  const userId = executor.id;
  const whitelistId = `antinuke_whitelist_${userId}`;
  const restoreId = `antinuke_restore_${userId}`;
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(whitelistId)
      .setLabel('Whitelist User')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(restoreId)
      .setLabel('Restore Permissions')
      .setStyle(ButtonStyle.Primary),
  );
  return { row, whitelistId, restoreId };
}

// builds action buttons for whitelisted user threshold notifications
function buildWhitelistedActionRow(executor: User | GuildMember): {
  row: ActionRowBuilder<MessageActionRowComponentBuilder>;
  unWhitelistId: string;
  kickId: string;
  banId: string;
  stripId: string;
} {
  const userId = executor.id;
  const unWhitelistId = `antinuke_unwhitelist_${userId}`;
  const kickId = `antinuke_kick_${userId}`;
  const banId = `antinuke_ban_${userId}`;
  const stripId = `antinuke_strip_${userId}`;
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
  return { row, unWhitelistId, kickId, banId, stripId };
}

// persists button metadata to local json fallback
function persistButtons(guildId: string, buttonMetas: AntiNukeButtonRecord[]): void {
  const existing = loadButtons(guildId);
  const now = Date.now();
  const merged: Record<string, AntiNukeButtonRecord> = { ...existing };
  for (const item of buttonMetas) {
    if (item.customId === undefined) continue;
    merged[item.customId] = {
      type: item.type,
      userId: item.userId,
      guildId: item.guildId || guildId,
      ownerId: item.ownerId ?? null,
      createdAt: now,
      expiresAt: now + EIGHT_HOURS_MS,
    };
  }
  saveButtons(guildId, merged);
}

// writes button metadata to redis (aero:btn:{customId}) and local json; prefix router handles clicks
async function registerAndPersistButtons(
  guildId: string,
  buttonMetas: AntiNukeButtonRecord[],
): Promise<void> {
  registerButtonPrefix('antinuke_', handleAntiNukePrefixButton);
  const now = Date.now();

  for (const item of buttonMetas) {
    if (item.customId === undefined) continue;
    const fullMeta: ButtonMetadata = {
      customId: item.customId,
      type: item.type,
      guildId: item.guildId || guildId,
      userId: item.userId,
      ownerId: item.ownerId ?? null,
      createdAt: now,
      expiresAt: now + EIGHT_HOURS_MS,
    };
    await savePersistentButton(fullMeta);
  }

  persistButtons(guildId, buttonMetas);
}

// parses customId fallback format antinuke_{action}_{userId} when redis metadata is absent
function parseAntiNukeCustomId(
  customId: string,
  guildId: string | null,
): AntiNukeButtonRecord | null {
  const match = /^antinuke_(whitelist|unwhitelist|restore|kick|ban|strip)_(\d+)$/.exec(customId);
  if (match === null || guildId === null) return null;
  const actionType = match[1];
  const userId = match[2];
  const now = Date.now();
  return {
    customId,
    type: actionType,
    userId,
    guildId,
    ownerId: null,
    createdAt: now,
    expiresAt: now + EIGHT_HOURS_MS,
  };
}

// handles antinuke_ prefix button interactions using redis metadata with local json fallback
async function handleAntiNukePrefixButton(
  interaction: ButtonInteraction,
  meta: ButtonMetadata | null,
): Promise<void> {
  let resolvedMeta: AntiNukeButtonRecord | null =
    meta !== null
      ? {
          customId: meta.customId,
          type: meta.type,
          userId: meta.userId ?? '',
          guildId: meta.guildId,
          ownerId: meta.ownerId ?? null,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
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
    resolvedMeta = parseAntiNukeCustomId(interaction.customId, interaction.guildId);
  }

  if (resolvedMeta === null || resolvedMeta.expiresAt < Date.now()) {
    await disableButtonOnMessage(interaction, true);
    await replySafe(interaction, 'This AntiNuke alert button has expired.');
    return;
  }

  await handleButtonAction(interaction, resolvedMeta);
}

// executes owner or trusted-user actions for antinuke alert buttons
async function handleButtonAction(
  interaction: ButtonInteraction,
  meta: AntiNukeButtonRecord,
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
    logger.warn(`[AntiNuke] button action without guild context for "${interaction.customId}"`);
    await disableButtonOnMessage(interaction, true);
    await replySafe(
      interaction,
      'Unable to resolve server context for this AntiNuke button. It may be expired.',
    );
    return;
  }

  const targetUserId = meta.userId;
  const targetUser = await guild.client.users.fetch(targetUserId).catch(() => null);
  const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
  if (targetUser === null) {
    await replySafe(interaction, 'The target user is no longer available.');
    return;
  }

  const antiNuke = getAntiNukeInstance();
  const guildId = guild.id;
  const currentConfig = antiNuke.getConfig(guildId);
  const actionType = meta.type;

  const executorMember =
    guild.members.cache.get(interaction.user.id) ??
    (await guild.members.fetch(interaction.user.id).catch(() => null));

  const isOwner =
    interaction.user.id === guild.ownerId ||
    (meta.ownerId !== null && interaction.user.id === meta.ownerId);

  if (executorMember === null && !isOwner) {
    await replySafe(interaction, 'You are not allowed to use AntiNuke owner controls.');
    return;
  }

  if (executorMember !== null && !isOwner && !isTrusted(interaction.user, guild, currentConfig)) {
    await replySafe(interaction, 'You are not allowed to use AntiNuke owner controls.');
    return;
  }

  try {
    if (actionType === 'whitelist') {
      const list = Array.isArray(currentConfig.whitelistedUsers)
        ? [...currentConfig.whitelistedUsers]
        : [];
      if (!list.includes(targetUserId)) {
        list.push(targetUserId);
      }
      await antiNuke.updateConfig(guildId, { whitelistedUsers: list });
      await replySafe(
        interaction,
        `**${targetUser.tag}** has been whitelisted for AntiNuke.`,
      );
    } else if (actionType === 'unwhitelist') {
      const list = Array.isArray(currentConfig.whitelistedUsers)
        ? currentConfig.whitelistedUsers
        : [];
      const filtered = list.filter((id) => id !== targetUserId);
      await antiNuke.updateConfig(guildId, { whitelistedUsers: filtered });
      await replySafe(
        interaction,
        `**${targetUser.tag}** has been removed from the AntiNuke whitelist.`,
      );
    } else if (actionType === 'restore') {
      const result = await restoreUserPermissions(guild, targetUserId);
      if (result.success) {
        await replySafe(
          interaction,
          `Restored **${String(result.restoredCount)}** role/permission change(s) for ${targetUser.tag}.`,
        );
      } else {
        await replySafe(
          interaction,
          `Could not restore permissions for ${targetUser.tag}: ${result.errors.join('\n') || 'Unknown reason'}`,
        );
      }
    } else if (actionType === 'kick' && targetMember !== null) {
      await targetMember.kick('AntiNuke owner action (kick via button)');
      await replySafe(interaction, `Kicked **${targetUser.tag}** from the server.`);
    } else if (actionType === 'ban' && targetMember !== null) {
      await targetMember.ban({ reason: 'AntiNuke owner action (ban via button)' });
      await replySafe(interaction, `Banned **${targetUser.tag}** from the server.`);
    } else if (actionType === 'strip' && targetMember !== null) {
      await stripDangerousRoles(guild, targetUser, targetMember);
      await replySafe(
        interaction,
        `Stripped dangerous roles/permissions from **${targetUser.tag}**.`,
      );
    } else {
      await replySafe(
        interaction,
        'Target member is no longer in the server or action is unavailable.',
      );
      return;
    }

    await disableButtonOnMessage(interaction, false);
  } catch (err: unknown) {
    logger.error(`[AntiNuke] button action "${actionType}" failed: ${formatError(err)}`);
    await replySafe(interaction, `Failed to process AntiNuke button action: ${formatError(err)}`);
  }
}

export {
  buildOwnerActionRow,
  buildWhitelistedActionRow,
  persistButtons,
  registerStoredButtons,
  registerAndPersistButtons,
  handleAntiNukePrefixButton,
};
export default {
  buildOwnerActionRow,
  buildWhitelistedActionRow,
  persistButtons,
  registerStoredButtons,
  registerAndPersistButtons,
  handleAntiNukePrefixButton,
};
