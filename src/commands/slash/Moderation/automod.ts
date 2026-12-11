import {
  ChannelType,
  ChatInputCommandInteraction,
  GuildMember,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  SlashCommandBuilder,
} from 'discord.js';
import autoMod from '../../../modules/automod';
import { buildAutoModPanel } from '../../../modules/helpers/automod/buttons';
import type { AutoModAction, AutoModConfig } from '../../../types/antiraid';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// checks administrator or manage-guild permissions across both guildmember and api interaction member payloads
async function hasAutoModAdminPermission(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.guild === null) {
    return false;
  }

  const rawMember = interaction.member;
  if (rawMember !== null && 'permissions' in rawMember) {
    const perms = (rawMember as GuildMember).permissions;
    if (typeof perms !== 'string') {
      return (
        perms.has(PermissionFlagsBits.Administrator) ||
        perms.has(PermissionFlagsBits.ManageGuild)
      );
    }
    const parsed = new PermissionsBitField(BigInt(perms));
    return (
      parsed.has(PermissionFlagsBits.Administrator) ||
      parsed.has(PermissionFlagsBits.ManageGuild)
    );
  }

  try {
    const fetched = await interaction.guild.members.fetch(interaction.user.id);
    return (
      fetched.permissions.has(PermissionFlagsBits.Administrator) ||
      fetched.permissions.has(PermissionFlagsBits.ManageGuild)
    );
  } catch (error: unknown) {
    logger.warn(
      `[Slash:AutoMod] failed fetching member ${interaction.user.id} in guild ${interaction.guild.id}: ${formatErrorMessage(error)}`,
    );
    return false;
  }
}

function buildStatusEmbed(config: AutoModConfig, guildName: string) {
  return createPlainEmbed({
    title: `AutoMod Status - ${guildName}`,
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
    footer: 'Use /automod panel for interactive button controls',
    timestamp: true,
  });
}

function parseWordTokens(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

const data = new SlashCommandBuilder()
  .setName('automod')
  .setDescription('Configure and manage local in-Discord AutoMod protections')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub.setName('panel').setDescription('Open the interactive AutoMod control panel'),
  )
  .addSubcommand((sub) =>
    sub.setName('status').setDescription('View current AutoMod settings and rule status'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('toggle')
      .setDescription('Enable or disable AutoMod for this server')
      .addBooleanOption((opt) =>
        opt
          .setName('enabled')
          .setDescription('Whether AutoMod should be enabled')
          .setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('rule')
      .setDescription('Enable, disable, or tune an individual AutoMod rule')
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('AutoMod rule to configure')
          .setRequired(true)
          .addChoices(
            { name: 'Bad Words', value: 'badwords' },
            { name: 'Invite Links', value: 'invites' },
            { name: 'Caps Filter', value: 'caps' },
            { name: 'Mention Spam', value: 'mentions' },
            { name: 'Zalgo Filter', value: 'zalgo' },
          ),
      )
      .addBooleanOption((opt) =>
        opt
          .setName('enabled')
          .setDescription('Enable or disable this rule')
          .setRequired(true),
      )
      .addIntegerOption((opt) =>
        opt
          .setName('threshold')
          .setDescription('Optional threshold (caps % or max mentions)')
          .setMinValue(1)
          .setMaxValue(100)
          .setRequired(false),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('action')
      .setDescription('Set AutoMod enforcement action, timeout duration, or log channel')
      .addStringOption((opt) =>
        opt
          .setName('type')
          .setDescription('Action taken when a message violates AutoMod rules')
          .setRequired(true)
          .addChoices(
            { name: 'Delete Message', value: 'delete' },
            { name: 'Warn User', value: 'warn' },
            { name: 'Timeout User', value: 'timeout' },
            { name: 'Kick User', value: 'kick' },
          ),
      )
      .addIntegerOption((opt) =>
        opt
          .setName('timeout_seconds')
          .setDescription('Timeout duration in seconds (10 to 2419200)')
          .setMinValue(10)
          .setMaxValue(2_419_200)
          .setRequired(false),
      )
      .addChannelOption((opt) =>
        opt
          .setName('log_channel')
          .setDescription('Channel for AutoMod violation logs')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('words')
      .setDescription('Manage the blocked words list for AutoMod')
      .addStringOption((opt) =>
        opt
          .setName('operation')
          .setDescription('Words list operation')
          .setRequired(true)
          .addChoices(
            { name: 'Add', value: 'add' },
            { name: 'Remove', value: 'remove' },
            { name: 'List', value: 'list' },
            { name: 'Clear', value: 'clear' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('word')
          .setDescription('Word or comma-separated words to add or remove')
          .setRequired(false),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('exempt')
      .setDescription('Manage exempt roles and channels for AutoMod')
      .addStringOption((opt) =>
        opt
          .setName('operation')
          .setDescription('Exemption operation')
          .setRequired(true)
          .addChoices(
            { name: 'Add', value: 'add' },
            { name: 'Remove', value: 'remove' },
            { name: 'List', value: 'list' },
          ),
      )
      .addRoleOption((opt) =>
        opt.setName('role').setDescription('Role to exempt or unexempt').setRequired(false),
      )
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('Channel to exempt or unexempt')
          .setRequired(false),
      ),
  );

export default {
  data,
  category: 'Moderation',
  async execute(
    interaction: ChatInputCommandInteraction,
  ): Promise<void> {
    if (interaction.guild === null) {
      await interaction.reply({
        content: 'AutoMod commands can only be used inside a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const authorized = await hasAutoModAdminPermission(interaction);
    if (!authorized) {
      await interaction.reply({
        content:
          'You need Administrator or Manage Server permission to configure AutoMod.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guild = interaction.guild;
    const subcommand = interaction.options.getSubcommand();

    try {
      switch (subcommand) {
        case 'panel': {
          const config = await autoMod.getConfigAsync(guild.id);
          const panel = buildAutoModPanel(
            guild.id,
            interaction.user.id,
            config,
            guild.name,
          );
          await interaction.reply({
            embeds: [panel.embed],
            components: panel.components,
          });
          return;
        }

        case 'status': {
          const config = await autoMod.getConfigAsync(guild.id);
          await interaction.reply({
            embeds: [buildStatusEmbed(config, guild.name)],
          });
          return;
        }

        case 'toggle': {
          const enabled = interaction.options.getBoolean('enabled', true);
          const updated = await autoMod.updateConfig(guild.id, { enabled });
          const embed = createPlainEmbed({
            title: 'AutoMod Updated',
            description: `AutoMod is now **${updated.enabled ? 'Enabled' : 'Disabled'}** for **${guild.name}**.`,
            timestamp: true,
          });
          await interaction.reply({ embeds: [embed] });
          return;
        }

        case 'rule': {
          const ruleName = interaction.options.getString('name', true);
          const enabled = interaction.options.getBoolean('enabled', true);
          const threshold = interaction.options.getInteger('threshold', false);

          const partial: Partial<AutoModConfig> = {};
          let summary = '';

          switch (ruleName) {
            case 'badwords':
              partial.badWordsEnabled = enabled;
              summary = `Bad Words filter set to **${enabled ? 'Enabled' : 'Disabled'}**.`;
              break;
            case 'invites':
              partial.inviteLinksEnabled = enabled;
              summary = `Invite Links filter set to **${enabled ? 'Enabled' : 'Disabled'}**.`;
              break;
            case 'caps':
              partial.capsFilterEnabled = enabled;
              if (threshold !== null) {
                partial.capsThresholdPercent = threshold;
              }
              summary = `Caps filter set to **${enabled ? 'Enabled' : 'Disabled'}**${threshold !== null ? ` (threshold: ${String(threshold)}%)` : ''}.`;
              break;
            case 'mentions':
              partial.mentionSpamEnabled = enabled;
              if (threshold !== null) {
                partial.maxMentions = threshold;
              }
              summary = `Mention Spam filter set to **${enabled ? 'Enabled' : 'Disabled'}**${threshold !== null ? ` (max mentions: ${String(threshold)})` : ''}.`;
              break;
            case 'zalgo':
              partial.zalgoEnabled = enabled;
              summary = `Zalgo filter set to **${enabled ? 'Enabled' : 'Disabled'}**.`;
              break;
            default:
              await interaction.reply({
                content: 'Unknown AutoMod rule specified.',
                flags: MessageFlags.Ephemeral,
              });
              return;
          }

          await autoMod.updateConfig(guild.id, partial);
          const embed = createPlainEmbed({
            title: 'AutoMod Rule Updated',
            description: summary,
            timestamp: true,
          });
          await interaction.reply({ embeds: [embed] });
          return;
        }

        case 'action': {
          const actionType = interaction.options.getString('type', true) as AutoModAction;
          const timeoutSeconds = interaction.options.getInteger('timeout_seconds', false);
          const logChannel = interaction.options.getChannel('log_channel', false);

          const partial: Partial<AutoModConfig> = { action: actionType };
          if (timeoutSeconds !== null) {
            partial.timeoutSeconds = timeoutSeconds;
          }
          if (logChannel !== null) {
            partial.logChannelId = logChannel.id;
          }

          const updated = await autoMod.updateConfig(guild.id, partial);
          const embed = createPlainEmbed({
            title: 'AutoMod Enforcement Updated',
            fields: [
              { name: 'Action', value: updated.action, inline: true },
              {
                name: 'Timeout Duration',
                value: `${String(updated.timeoutSeconds)}s`,
                inline: true,
              },
              {
                name: 'Log Channel',
                value:
                  updated.logChannelId !== null
                    ? `<#${updated.logChannelId}>`
                    : 'Not configured',
                inline: true,
              },
            ],
            timestamp: true,
          });
          await interaction.reply({ embeds: [embed] });
          return;
        }

        case 'words': {
          const operation = interaction.options.getString('operation', true);
          const rawWord = interaction.options.getString('word', false);
          const current = await autoMod.getConfigAsync(guild.id);

          if (operation === 'list') {
            const listValue =
              current.badWords.length > 0
                ? current.badWords.join(', ').slice(0, 1000)
                : 'No blocked words configured.';
            const embed = createPlainEmbed({
              title: `AutoMod Blocked Words (${String(current.badWords.length)})`,
              description: listValue,
              timestamp: true,
            });
            await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
            return;
          }

          if (operation === 'clear') {
            await autoMod.updateConfig(guild.id, { badWords: [] });
            const embed = createPlainEmbed({
              title: 'AutoMod Blocked Words Cleared',
              description: 'All blocked words have been removed.',
              timestamp: true,
            });
            await interaction.reply({ embeds: [embed] });
            return;
          }

          if (rawWord === null || rawWord.trim().length === 0) {
            await interaction.reply({
              content: 'Please provide a word or comma-separated words.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const tokens = parseWordTokens(rawWord);
          if (tokens.length === 0) {
            await interaction.reply({
              content: 'No valid words were provided.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const wordSet = new Set(current.badWords);
          if (operation === 'add') {
            for (const token of tokens) {
              wordSet.add(token);
            }
          } else if (operation === 'remove') {
            for (const token of tokens) {
              wordSet.delete(token);
            }
          }

          const updated = await autoMod.updateConfig(guild.id, {
            badWords: Array.from(wordSet),
          });
          const embed = createPlainEmbed({
            title: 'AutoMod Blocked Words Updated',
            description: `${operation === 'add' ? 'Added' : 'Removed'} ${String(tokens.length)} word(s). Total configured: **${String(updated.badWords.length)}**.`,
            timestamp: true,
          });
          await interaction.reply({ embeds: [embed] });
          return;
        }

        case 'exempt': {
          const operation = interaction.options.getString('operation', true);
          const role = interaction.options.getRole('role', false);
          const channel = interaction.options.getChannel('channel', false);
          const current = await autoMod.getConfigAsync(guild.id);

          if (operation === 'list') {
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
            await interaction.reply({ embeds: [embed] });
            return;
          }

          if (role === null && channel === null) {
            await interaction.reply({
              content: 'Specify a role or channel to add or remove from exemptions.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const roleSet = new Set(current.exemptRoles);
          const channelSet = new Set(current.exemptChannels);

          if (operation === 'add') {
            if (role !== null) roleSet.add(role.id);
            if (channel !== null) channelSet.add(channel.id);
          } else if (operation === 'remove') {
            if (role !== null) roleSet.delete(role.id);
            if (channel !== null) channelSet.delete(channel.id);
          }

          const updated = await autoMod.updateConfig(guild.id, {
            exemptRoles: Array.from(roleSet),
            exemptChannels: Array.from(channelSet),
          });
          const embed = createPlainEmbed({
            title: 'AutoMod Exemptions Updated',
            fields: [
              {
                name: 'Exempt Roles',
                value: String(updated.exemptRoles.length),
                inline: true,
              },
              {
                name: 'Exempt Channels',
                value: String(updated.exemptChannels.length),
                inline: true,
              },
            ],
            timestamp: true,
          });
          await interaction.reply({ embeds: [embed] });
          return;
        }

        default:
          await interaction.reply({
            content: 'Unknown AutoMod subcommand.',
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (error: unknown) {
      logger.error(
        `[Slash:AutoMod] subcommand "${subcommand}" failed in guild ${guild.id}: ${formatErrorMessage(error)}`,
      );
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({
          content: 'An error occurred while executing the AutoMod command.',
          flags: MessageFlags.Ephemeral,
        });
      } else {
        await interaction.reply({
          content: 'An error occurred while executing the AutoMod command.',
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  },
};
