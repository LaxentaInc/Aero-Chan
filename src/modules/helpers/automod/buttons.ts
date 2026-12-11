import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  GuildMember,
  PermissionFlagsBits,
} from 'discord.js';
import {
  registerButtonPrefix,
  replySafe,
} from '../../../handlers/buttonHandler';
import type { AutoModAction, AutoModConfig } from '../../../types/antiraid';
import type { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

export const AUTOMOD_BUTTON_PREFIX = 'automod:';

const ACTION_CYCLE = ['delete', 'warn', 'timeout', 'kick'] as const;

// minimal manager contract so buttons.ts avoids circular initialization with automod.ts
export interface AutoModPanelManager {
  getConfigAsync: (guildId: string) => Promise<AutoModConfig>;
  updateConfig: (
    guildId: string,
    partial: Partial<AutoModConfig>,
  ) => Promise<AutoModConfig>;
}

export interface ParsedAutoModButtonId {
  guildId: string;
  ownerUserId: string;
  action: string;
  param: string;
}

export interface AutoModPanelPayload {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
}

let boundManager: AutoModPanelManager | null = null;
let prefixRegistered = false;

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

// lazily resolves the singleton automod manager if button registration was called without arguments
function resolveManager(): AutoModPanelManager {
  if (boundManager !== null) {
    return boundManager;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('../../automod') as {
    autoMod?: AutoModPanelManager;
    default?: AutoModPanelManager;
  };
  const resolved = mod.autoMod ?? mod.default;
  if (resolved === undefined) {
    throw new Error('[AutoMod:Buttons] failed to resolve AutoModManager singleton');
  }
  boundManager = resolved;
  return resolved;
}

// parses custom id format automod:{guild_id}:{owner_user_id}:{action}:{param}
export function parseAutoModCustomId(
  customId: string,
): ParsedAutoModButtonId | null {
  if (!customId.startsWith(AUTOMOD_BUTTON_PREFIX)) {
    return null;
  }
  const parts = customId.split(':');
  if (parts.length !== 5) {
    return null;
  }
  const guildId = parts.at(1) ?? '';
  const ownerUserId = parts.at(2) ?? '';
  const action = parts.at(3) ?? '';
  const param = parts.at(4) ?? '';
  if (
    guildId.length === 0 ||
    ownerUserId.length === 0 ||
    action.length === 0 ||
    param.length === 0
  ) {
    return null;
  }
  return { guildId, ownerUserId, action, param };
}

function nextActionInCycle(current: AutoModAction): AutoModAction {
  const index = ACTION_CYCLE.indexOf(current);
  if (index === -1) {
    return 'timeout';
  }
  const next = ACTION_CYCLE.at((index + 1) % ACTION_CYCLE.length);
  return next ?? 'timeout';
}

// builds plain-embed interactive control panel with custom ids strictly <= 100 characters
export function buildAutoModPanel(
  guildId: string,
  ownerUserId: string,
  config: AutoModConfig,
  guildName?: string,
): AutoModPanelPayload {
  const title =
    typeof guildName === 'string' && guildName.trim().length > 0
      ? `AutoMod Control Panel - ${guildName.trim()}`
      : 'AutoMod Control Panel';

  const embed = createPlainEmbed({
    title,
    description:
      'Configure local in-Discord AutoMod rules and enforcement actions. Changes are saved immediately.',
    fields: [
      {
        name: 'Master Status',
        value: config.enabled ? 'Enabled' : 'Disabled',
        inline: true,
      },
      {
        name: 'Enforcement Action',
        value:
          config.action === 'timeout'
            ? `TIMEOUT (${String(config.timeoutSeconds)}s)`
            : config.action.toUpperCase(),
        inline: true,
      },
      {
        name: 'Log Channel',
        value:
          config.logChannelId !== null
            ? `<#${config.logChannelId}>`
            : 'Not configured',
        inline: true,
      },
      {
        name: 'Bad Words',
        value: config.badWordsEnabled
          ? `Enabled (${String(config.badWords.length)} words)`
          : 'Disabled',
        inline: true,
      },
      {
        name: 'Invite Links',
        value: config.inviteLinksEnabled ? 'Enabled' : 'Disabled',
        inline: true,
      },
      {
        name: 'Caps Filter',
        value: config.capsFilterEnabled
          ? `Enabled (${String(config.capsThresholdPercent)}%)`
          : 'Disabled',
        inline: true,
      },
      {
        name: 'Mention Spam',
        value: config.mentionSpamEnabled
          ? `Enabled (max ${String(config.maxMentions)})`
          : 'Disabled',
        inline: true,
      },
      {
        name: 'Zalgo Filter',
        value: config.zalgoEnabled ? 'Enabled' : 'Disabled',
        inline: true,
      },
      {
        name: 'Exemptions',
        value: `${String(config.exemptRoles.length)} roles, ${String(config.exemptChannels.length)} channels`,
        inline: true,
      },
    ],
    footer: 'Aero AutoMod | Controlled inside Discord',
    timestamp: true,
  });

  const makeId = (action: string, param: string): string =>
    `automod:${guildId}:${ownerUserId}:${action}:${param}`;

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'master'))
      .setLabel(config.enabled ? 'AutoMod: ON' : 'AutoMod: OFF')
      .setStyle(config.enabled ? ButtonStyle.Success : ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'badwords'))
      .setLabel(config.badWordsEnabled ? 'Bad Words: ON' : 'Bad Words: OFF')
      .setStyle(
        config.badWordsEnabled ? ButtonStyle.Success : ButtonStyle.Secondary,
      ),
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'invites'))
      .setLabel(config.inviteLinksEnabled ? 'Invites: ON' : 'Invites: OFF')
      .setStyle(
        config.inviteLinksEnabled ? ButtonStyle.Success : ButtonStyle.Secondary,
      ),
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'caps'))
      .setLabel(config.capsFilterEnabled ? 'Caps: ON' : 'Caps: OFF')
      .setStyle(
        config.capsFilterEnabled ? ButtonStyle.Success : ButtonStyle.Secondary,
      ),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'mentions'))
      .setLabel(config.mentionSpamEnabled ? 'Mentions: ON' : 'Mentions: OFF')
      .setStyle(
        config.mentionSpamEnabled ? ButtonStyle.Success : ButtonStyle.Secondary,
      ),
    new ButtonBuilder()
      .setCustomId(makeId('toggle', 'zalgo'))
      .setLabel(config.zalgoEnabled ? 'Zalgo: ON' : 'Zalgo: OFF')
      .setStyle(
        config.zalgoEnabled ? ButtonStyle.Success : ButtonStyle.Secondary,
      ),
    new ButtonBuilder()
      .setCustomId(makeId('cycle', 'action'))
      .setLabel(`Action: ${config.action}`)
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(makeId('refresh', 'panel'))
      .setLabel('Refresh')
      .setStyle(ButtonStyle.Secondary),
  );

  return { embed, components: [row1, row2] };
}

// verifies live administrator or manage-guild permission on the clicking member
async function verifyButtonMemberAuthorization(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (interaction.guild === null) {
    await replySafe(
      interaction,
      'AutoMod panel controls can only be used inside a server.',
      true,
    );
    return false;
  }

  let member: GuildMember | null = null;
  try {
    member = await interaction.guild.members.fetch(interaction.user.id);
  } catch (error: unknown) {
    logger.warn(
      `[AutoMod:Buttons] failed fetching member ${interaction.user.id} in guild ${interaction.guild.id}: ${formatErrorMessage(error)}`,
    );
  }

  member ??= interaction.guild.members.cache.get(interaction.user.id) ?? null;

  if (
    member === null &&
    interaction.member !== null &&
    'permissions' in interaction.member
  ) {
    const candidate = interaction.member as GuildMember;
    if (typeof candidate.permissions !== 'string') {
      member = candidate;
    }
  }

  if (member === null) {
    await replySafe(
      interaction,
      'Unable to verify your server permissions for AutoMod controls.',
      true,
    );
    return false;
  }

  const allowed =
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild);

  if (!allowed) {
    await replySafe(
      interaction,
      'You need Administrator or Manage Server permission to use AutoMod controls.',
      true,
    );
    return false;
  }

  return true;
}

// handles all automod:* panel interactions routed from button handler
export async function handleAutoModButton(
  interaction: ButtonInteraction,
): Promise<void> {
  if (interaction.guild === null) {
    await replySafe(
      interaction,
      'AutoMod panel controls can only be used inside a server.',
      true,
    );
    return;
  }

  const parsed = parseAutoModCustomId(interaction.customId);
  if (parsed?.guildId !== interaction.guild.id) {
    await replySafe(
      interaction,
      'This AutoMod control button is invalid or belongs to another server.',
      true,
    );
    return;
  }

  const authorized = await verifyButtonMemberAuthorization(interaction);
  if (!authorized) {
    return;
  }

  const manager = resolveManager();
  const current = await manager.getConfigAsync(parsed.guildId);
  const actionKey = `${parsed.action}:${parsed.param}`;

  let partial: Partial<AutoModConfig> | null;
  switch (actionKey) {
    case 'toggle:master':
      partial = { enabled: !current.enabled };
      break;
    case 'toggle:badwords':
      partial = { badWordsEnabled: !current.badWordsEnabled };
      break;
    case 'toggle:invites':
      partial = { inviteLinksEnabled: !current.inviteLinksEnabled };
      break;
    case 'toggle:caps':
      partial = { capsFilterEnabled: !current.capsFilterEnabled };
      break;
    case 'toggle:mentions':
      partial = { mentionSpamEnabled: !current.mentionSpamEnabled };
      break;
    case 'toggle:zalgo':
      partial = { zalgoEnabled: !current.zalgoEnabled };
      break;
    case 'cycle:action':
      partial = { action: nextActionInCycle(current.action) };
      break;
    case 'refresh:panel':
      partial = null;
      break;
    default:
      await replySafe(interaction, 'Unknown AutoMod panel action.', true);
      return;
  }

  const updated =
    partial !== null
      ? await manager.updateConfig(parsed.guildId, partial)
      : current;

  const panel = buildAutoModPanel(
    parsed.guildId,
    parsed.ownerUserId,
    updated,
    interaction.guild.name,
  );

  try {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.update({
        embeds: [panel.embed],
        components: panel.components,
      });
    } else {
      await interaction.editReply({
        embeds: [panel.embed],
        components: panel.components,
      });
    }
  } catch (error: unknown) {
    const code = getDiscordErrorCode(error);
    if (code === 10008 || code === 10062) {
      logger.warn(
        `[AutoMod:Buttons] skipped panel update in guild ${parsed.guildId} (code ${String(code)}): ${formatErrorMessage(error)}`,
      );
      return;
    }
    logger.error(
      `[AutoMod:Buttons] failed updating panel for guild ${parsed.guildId}: ${formatErrorMessage(error)}`,
    );
    await replySafe(
      interaction,
      'Failed to update the AutoMod control panel.',
      true,
    );
  }
}

// registers the automod: prefix router with button handler and optionally binds a manager instance
export function registerAutoModButtons(manager?: AutoModPanelManager): void {
  if (manager !== undefined) {
    boundManager = manager;
  }
  if (!prefixRegistered) {
    registerButtonPrefix(AUTOMOD_BUTTON_PREFIX, handleAutoModButton);
    prefixRegistered = true;
  }
}

// startup hook matching protection module conventions for button initialization
export function initAutoModButtons(
  _client?: ExtendedClient,
  manager?: AutoModPanelManager,
): void {
  registerAutoModButtons(manager);
}

// register prefix router eagerly at import time (in-memory only, zero db or redis i/o)
registerAutoModButtons();
