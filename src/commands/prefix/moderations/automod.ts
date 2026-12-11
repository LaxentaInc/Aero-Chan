import { Message, PermissionFlagsBits } from 'discord.js';
import autoMod from '../../../modules/automod';
import { buildAutoModPanel } from '../../../modules/helpers/automod/buttons';
import type { AutoModAction, AutoModConfig } from '../../../types/antiraid';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

const VALID_ACTIONS = new Set<AutoModAction>(['delete', 'warn', 'timeout', 'kick']);

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseBooleanArg(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'on' || lowered === 'enable' || lowered === 'true' || lowered === '1') {
    return true;
  }
  if (lowered === 'off' || lowered === 'disable' || lowered === 'false' || lowered === '0') {
    return false;
  }
  return null;
}

function extractSnowflake(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const match = /\d{15,22}/.exec(raw);
  return match !== null ? match[0] : null;
}

function parseWordList(tokens: string[]): string[] {
  return tokens
    .join(' ')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function buildUsageEmbed() {
  return createPlainEmbed({
    title: 'AutoMod Command Usage',
    description: 'Manage local in-Discord AutoMod rules without leaving Discord.',
    fields: [
      { name: '!automod panel', value: 'Open the interactive AutoMod control panel', inline: false },
      { name: '!automod on | off | status', value: 'Toggle AutoMod or view active settings', inline: false },
      {
        name: '!automod rule <badwords|invites|caps|mentions|zalgo> <on|off> [threshold]',
        value: 'Toggle a rule and optionally set caps % or max mentions',
        inline: false,
      },
      {
        name: '!automod action <delete|warn|timeout|kick> [timeoutSeconds]',
        value: 'Set enforcement action and optional timeout duration',
        inline: false,
      },
      {
        name: '!automod words <add|remove|list|clear> [words]',
        value: 'Manage blocked words (comma-separated for multiple)',
        inline: false,
      },
      {
        name: '!automod exempt <add|remove|list> [@role|#channel|id]',
        value: 'Manage exempt roles and channels',
        inline: false,
      },
      {
        name: '!automod log <#channel|channelId|off>',
        value: 'Set or clear the AutoMod log channel',
        inline: false,
      },
    ],
    footer: 'Requires Administrator or Manage Server permission',
  });
}

export default {
  name: 'automod',
  description: 'Configure and manage local in-Discord AutoMod protections',
  aliases: ['am'],
  permissions: PermissionFlagsBits.ManageGuild,
  cooldown: 3,
  category: 'Moderation',
  async execute(message: Message, args: string[]): Promise<void> {
    if (message.guild === null || message.member === null) {
      await message.reply('AutoMod commands can only be used inside a server.');
      return;
    }

    const authorized =
      message.member.permissions.has(PermissionFlagsBits.Administrator) ||
      message.member.permissions.has(PermissionFlagsBits.ManageGuild);

    if (!authorized) {
      await message.reply(
        'You need Administrator or Manage Server permission to configure AutoMod.',
      );
      return;
    }

    const guild = message.guild;
    const subcommand = (args.at(0) ?? 'panel').toLowerCase();

    try {
      switch (subcommand) {
        case 'panel': {
          const config = await autoMod.getConfigAsync(guild.id);
          const panel = buildAutoModPanel(
            guild.id,
            message.author.id,
            config,
            guild.name,
          );
          await message.reply({
            embeds: [panel.embed],
            components: panel.components,
          });
          return;
        }

        case 'on':
        case 'enable': {
          await autoMod.toggleModule(guild.id, true);
          const embed = createPlainEmbed({
            title: 'AutoMod Enabled',
            description: `AutoMod is now **Enabled** for **${guild.name}**.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'off':
        case 'disable': {
          await autoMod.toggleModule(guild.id, false);
          const embed = createPlainEmbed({
            title: 'AutoMod Disabled',
            description: `AutoMod is now **Disabled** for **${guild.name}**.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'status': {
          const config = await autoMod.getConfigAsync(guild.id);
          const embed = createPlainEmbed({
            title: `AutoMod Status - ${guild.name}`,
            fields: [
              {
                name: 'Master Status',
                value: config.enabled ? 'Enabled' : 'Disabled',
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
            footer: 'Use !automod panel for interactive button controls',
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'action': {
          const actionArg = args.at(1)?.toLowerCase() as AutoModAction | undefined;
          if (actionArg === undefined || !VALID_ACTIONS.has(actionArg)) {
            await message.reply(
              'Specify a valid action: `delete`, `warn`, `timeout`, or `kick`.',
            );
            return;
          }

          const partial: Partial<AutoModConfig> = { action: actionArg };
          const rawTimeout = args.at(2);
          if (rawTimeout !== undefined) {
            const parsedSeconds = Number.parseInt(rawTimeout, 10);
            if (!Number.isFinite(parsedSeconds) || parsedSeconds < 10) {
              await message.reply(
                'Timeout duration must be an integer >= 10 seconds.',
              );
              return;
            }
            partial.timeoutSeconds = parsedSeconds;
          }

          const updated = await autoMod.updateConfig(guild.id, partial);
          const embed = createPlainEmbed({
            title: 'AutoMod Action Updated',
            description: `Enforcement action set to **${updated.action}**${updated.action === 'timeout' ? ` (${String(updated.timeoutSeconds)}s)` : ''}.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'rule': {
          const ruleKey = args.at(1)?.toLowerCase();
          const state = parseBooleanArg(args.at(2));
          if (ruleKey === undefined || state === null) {
            await message.reply(
              'Usage: `!automod rule <badwords|invites|caps|mentions|zalgo> <on|off> [threshold]`',
            );
            return;
          }

          const rawThreshold = args.at(3);
          const thresholdArg =
            rawThreshold !== undefined ? Number.parseInt(rawThreshold, 10) : null;
          if (thresholdArg !== null && (!Number.isFinite(thresholdArg) || thresholdArg < 1)) {
            await message.reply('Threshold must be a positive integer.');
            return;
          }

          const partial: Partial<AutoModConfig> = {};
          let description = '';

          switch (ruleKey) {
            case 'badwords':
            case 'bad_words':
              partial.badWordsEnabled = state;
              description = `Bad Words filter set to **${state ? 'Enabled' : 'Disabled'}**.`;
              break;
            case 'invites':
            case 'invite':
            case 'invite_links':
              partial.inviteLinksEnabled = state;
              description = `Invite Links filter set to **${state ? 'Enabled' : 'Disabled'}**.`;
              break;
            case 'caps':
            case 'caps_filter':
              partial.capsFilterEnabled = state;
              if (thresholdArg !== null) {
                partial.capsThresholdPercent = thresholdArg;
              }
              description = `Caps filter set to **${state ? 'Enabled' : 'Disabled'}**${thresholdArg !== null ? ` (threshold: ${String(thresholdArg)}%)` : ''}.`;
              break;
            case 'mentions':
            case 'mention_spam':
              partial.mentionSpamEnabled = state;
              if (thresholdArg !== null) {
                partial.maxMentions = thresholdArg;
              }
              description = `Mention Spam filter set to **${state ? 'Enabled' : 'Disabled'}**${thresholdArg !== null ? ` (max mentions: ${String(thresholdArg)})` : ''}.`;
              break;
            case 'zalgo':
              partial.zalgoEnabled = state;
              description = `Zalgo filter set to **${state ? 'Enabled' : 'Disabled'}**.`;
              break;
            default:
              await message.reply(
                'Unknown rule. Valid rules: `badwords`, `invites`, `caps`, `mentions`, `zalgo`.',
              );
              return;
          }

          await autoMod.updateConfig(guild.id, partial);
          const embed = createPlainEmbed({
            title: 'AutoMod Rule Updated',
            description,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'words': {
          const op = args.at(1)?.toLowerCase();
          const current = await autoMod.getConfigAsync(guild.id);

          if (op === 'list') {
            const listText =
              current.badWords.length > 0
                ? current.badWords.join(', ').slice(0, 1000)
                : 'No blocked words configured.';
            const embed = createPlainEmbed({
              title: `AutoMod Blocked Words (${String(current.badWords.length)})`,
              description: listText,
              timestamp: true,
            });
            await message.reply({ embeds: [embed] });
            return;
          }

          if (op === 'clear') {
            await autoMod.updateConfig(guild.id, { badWords: [] });
            const embed = createPlainEmbed({
              title: 'AutoMod Blocked Words Cleared',
              description: 'All blocked words have been removed.',
              timestamp: true,
            });
            await message.reply({ embeds: [embed] });
            return;
          }

          if (op !== 'add' && op !== 'remove') {
            await message.reply(
              'Usage: `!automod words <add|remove|list|clear> [word]`',
            );
            return;
          }

          const tokens = parseWordList(args.slice(2));
          if (tokens.length === 0) {
            await message.reply('Provide at least one word to add or remove.');
            return;
          }

          const wordSet = new Set(current.badWords);
          for (const token of tokens) {
            if (op === 'add') {
              wordSet.add(token);
            } else {
              wordSet.delete(token);
            }
          }

          const updated = await autoMod.updateConfig(guild.id, {
            badWords: Array.from(wordSet),
          });
          const embed = createPlainEmbed({
            title: 'AutoMod Blocked Words Updated',
            description: `${op === 'add' ? 'Added' : 'Removed'} ${String(tokens.length)} word(s). Total configured: **${String(updated.badWords.length)}**.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'exempt': {
          const op = args.at(1)?.toLowerCase();
          const current = await autoMod.getConfigAsync(guild.id);

          if (op === 'list') {
            const rolesText =
              current.exemptRoles.length > 0
                ? current.exemptRoles.map((id) => `<@&${id}>`).join(', ').slice(0, 1000)
                : 'None';
            const channelsText =
              current.exemptChannels.length > 0
                ? current.exemptChannels.map((id) => `<#${id}>`).join(', ').slice(0, 1000)
                : 'None';
            const embed = createPlainEmbed({
              title: 'AutoMod Exemptions',
              fields: [
                { name: 'Exempt Roles', value: rolesText, inline: false },
                { name: 'Exempt Channels', value: channelsText, inline: false },
              ],
              timestamp: true,
            });
            await message.reply({ embeds: [embed] });
            return;
          }

          if (op !== 'add' && op !== 'remove') {
            await message.reply(
              'Usage: `!automod exempt <add|remove|list> [@role|#channel|id]`',
            );
            return;
          }

          const rawTarget = args.at(2);
          const targetId = extractSnowflake(rawTarget);
          if (targetId === null) {
            await message.reply('Mention a role or channel, or provide its ID.');
            return;
          }

          const isRole =
            (rawTarget ?? '').startsWith('<@&') || guild.roles.cache.has(targetId);
          const isChannel =
            (rawTarget ?? '').startsWith('<#') || guild.channels.cache.has(targetId);

          if (!isRole && !isChannel) {
            await message.reply(
              'Could not match that ID to a role or channel in this server.',
            );
            return;
          }

          const roleSet = new Set(current.exemptRoles);
          const channelSet = new Set(current.exemptChannels);

          if (isRole) {
            if (op === 'add') roleSet.add(targetId);
            else roleSet.delete(targetId);
          }
          if (isChannel) {
            if (op === 'add') channelSet.add(targetId);
            else channelSet.delete(targetId);
          }

          const updated = await autoMod.updateConfig(guild.id, {
            exemptRoles: Array.from(roleSet),
            exemptChannels: Array.from(channelSet),
          });
          const embed = createPlainEmbed({
            title: 'AutoMod Exemptions Updated',
            description: `Exemptions updated. Roles: **${String(updated.exemptRoles.length)}**, Channels: **${String(updated.exemptChannels.length)}**.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'log': {
          const rawChannelArg = args.at(1);
          const targetArg = rawChannelArg?.toLowerCase();
          if (targetArg === 'off' || targetArg === 'none' || targetArg === 'clear') {
            await autoMod.updateConfig(guild.id, { logChannelId: null });
            const embed = createPlainEmbed({
              title: 'AutoMod Log Channel Cleared',
              description: 'AutoMod violation logging has been disabled.',
              timestamp: true,
            });
            await message.reply({ embeds: [embed] });
            return;
          }

          const channelId = extractSnowflake(rawChannelArg);
          if (channelId === null) {
            await message.reply(
              'Usage: `!automod log <#channel|channelId|off>`',
            );
            return;
          }

          await autoMod.updateConfig(guild.id, { logChannelId: channelId });
          const embed = createPlainEmbed({
            title: 'AutoMod Log Channel Updated',
            description: `AutoMod violation logs will be sent to <#${channelId}>.`,
            timestamp: true,
          });
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'help':
        default: {
          await message.reply({ embeds: [buildUsageEmbed()] });
        }
      }
    } catch (error: unknown) {
      logger.error(
        `[Prefix:AutoMod] subcommand "${subcommand}" failed in guild ${guild.id}: ${formatErrorMessage(error)}`,
      );
      await message.reply('An error occurred while executing the AutoMod command.');
    }
  },
};
