import fs from 'fs';
import path from 'path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { registerButton } from '../../../handlers/buttonHandler';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

interface SlashHelpEntry {
  name: string;
  description: string;
}

interface SlashHelpState {
  currentCategory: string | null;
  commandPage: number;
  categories: Record<string, SlashHelpEntry[]>;
  dropdownOptions: { label: string; description: string; value: string }[];
  commandsPerPage: number;
}

interface LoadedSlashModule {
  data?: {
    name?: string;
    description?: string;
  };
  default?: LoadedSlashModule;
}

const helpState = new Map<string, SlashHelpState>();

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

async function deferSafe(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) {
    try {
      await interaction.deferUpdate();
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 10062 || code === 10008) {
        logger.warn(`[Slash:help] deferUpdate skipped (code ${String(code)})`);
        return;
      }
      logger.error(`[Slash:help] deferUpdate failed: ${formatErrorMessage(error)}`);
    }
  }
}

async function editSafe(
  interaction: ButtonInteraction,
  options: { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] },
): Promise<void> {
  try {
    await interaction.editReply(options);
  } catch (error: unknown) {
    const code = getDiscordErrorCode(error);
    if (code === 10062 || code === 10008) {
      logger.warn(`[Slash:help] editReply skipped (code ${String(code)})`);
      return;
    }
    logger.error(`[Slash:help] editReply failed: ${formatErrorMessage(error)}`);
  }
}

function getCategoryDropdown(
  dropdownOptions: { label: string; description: string; value: string }[],
  page: number,
  categoriesPerPage = 25,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const options = dropdownOptions.slice(
    page * categoriesPerPage,
    (page + 1) * categoriesPerPage,
  );
  const select = new StringSelectMenuBuilder()
    .setCustomId('help-category-select')
    .setPlaceholder('Choose a command category...')
    .addOptions(options);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildMainSlashHelpEmbed(
  client: Client,
  totalCategories: number,
  totalCommands: number,
): EmbedBuilder {
  const avatarUrl = client.user?.displayAvatarURL();
  const embed = createPlainEmbed({
    title: 'Command Help Menu',
    description: [
      'Select a category below to explore available slash commands.',
      '',
      'Statistics:',
      `- ${String(totalCategories)} Categories`,
      `- ${String(totalCommands)} Total Commands`,
      '',
      'In-Discord Controls: `/automod panel`, `/antiraid panel`, or mention `@Aero` with natural language.',
      'Product website: https://colorwall.xyz (no bot website/dashboard for now).',
    ].join('\n'),
    footer:
      avatarUrl !== undefined
        ? { text: 'Use !help to view prefix commands', iconURL: avatarUrl }
        : 'Use !help to view prefix commands',
    timestamp: true,
  });

  if (avatarUrl !== undefined) {
    embed.setThumbnail(avatarUrl);
  }
  return embed;
}

function getCategoryCommandEmbed(
  categoryName: string,
  cmds: SlashHelpEntry[],
  commandPage: number,
  commandsPerPage: number,
  client: Client,
): EmbedBuilder {
  const totalPages = Math.max(1, Math.ceil(cmds.length / commandsPerPage));
  const totalCommands = cmds.length;
  const avatarUrl = client.user?.displayAvatarURL();

  const pageCommands = cmds.slice(
    commandPage * commandsPerPage,
    (commandPage + 1) * commandsPerPage,
  );

  const commandList = pageCommands
    .map((cmd) => `**${cmd.name}**\n${cmd.description}`)
    .join('\n\n');

  return createPlainEmbed({
    title: `${categoryName.charAt(0).toUpperCase()}${categoryName.slice(1)} Commands`,
    description: `Showing **${String(totalCommands)}** command${totalCommands !== 1 ? 's' : ''} in this category.`,
    fields: [
      {
        name: 'Commands',
        value: commandList.length > 0 ? commandList : 'No commands available.',
        inline: false,
      },
    ],
    footer:
      avatarUrl !== undefined
        ? {
            text: `Page ${String(commandPage + 1)}/${String(totalPages)} | Use !help for prefix commands`,
            iconURL: avatarUrl,
          }
        : `Page ${String(commandPage + 1)}/${String(totalPages)} | Use !help for prefix commands`,
    timestamp: true,
  });
}

async function createCommandPaginationRow(
  messageId: string,
  commandPage: number,
  totalPages: number,
  userId: string,
): Promise<ActionRowBuilder<ButtonBuilder> | null> {
  const components: ButtonBuilder[] = [];

  if (commandPage > 0) {
    const prevId = `help-${messageId}-prev-${String(commandPage)}`;
    await registerButton(
      prevId,
      [userId],
      async (interaction) => {
        await deferSafe(interaction);
        const state = helpState.get(messageId);
        const currentCategory = state?.currentCategory ?? null;
        if (state === undefined || currentCategory === null) {
          return;
        }
        state.commandPage -= 1;
        const cmds = state.categories[currentCategory] ?? [];
        const newTotalPages = Math.max(1, Math.ceil(cmds.length / state.commandsPerPage));
        const commandEmbed = getCategoryCommandEmbed(
          currentCategory,
          cmds,
          state.commandPage,
          state.commandsPerPage,
          interaction.client,
        );
        const newRow = await createCommandPaginationRow(
          messageId,
          state.commandPage,
          newTotalPages,
          userId,
        );
        await editSafe(interaction, {
          embeds: [commandEmbed],
          components: newRow !== null ? [newRow] : [],
        });
      },
      { type: 'custom' },
    );
    components.push(
      new ButtonBuilder()
        .setCustomId(prevId)
        .setLabel('Previous')
        .setStyle(ButtonStyle.Primary),
    );
  }

  if (commandPage < totalPages - 1) {
    const nextId = `help-${messageId}-next-${String(commandPage)}`;
    await registerButton(
      nextId,
      [userId],
      async (interaction) => {
        await deferSafe(interaction);
        const state = helpState.get(messageId);
        const currentCategory = state?.currentCategory ?? null;
        if (state === undefined || currentCategory === null) {
          return;
        }
        state.commandPage += 1;
        const cmds = state.categories[currentCategory] ?? [];
        const newTotalPages = Math.max(1, Math.ceil(cmds.length / state.commandsPerPage));
        const commandEmbed = getCategoryCommandEmbed(
          currentCategory,
          cmds,
          state.commandPage,
          state.commandsPerPage,
          interaction.client,
        );
        const newRow = await createCommandPaginationRow(
          messageId,
          state.commandPage,
          newTotalPages,
          userId,
        );
        await editSafe(interaction, {
          embeds: [commandEmbed],
          components: newRow !== null ? [newRow] : [],
        });
      },
      { type: 'custom' },
    );
    components.push(
      new ButtonBuilder()
        .setCustomId(nextId)
        .setLabel('Next')
        .setStyle(ButtonStyle.Primary),
    );
  }

  const backId = `help-${messageId}-back`;
  await registerButton(
    backId,
    [userId],
    async (interaction) => {
      await deferSafe(interaction);
      const state = helpState.get(messageId);
      if (state === undefined) {
        return;
      }
      state.currentCategory = null;
      state.commandPage = 0;
      const totalCategories = Object.keys(state.categories).length;
      const totalCommands = Object.values(state.categories).reduce(
        (acc, cmds) => acc + cmds.length,
        0,
      );
      const mainEmbed = buildMainSlashHelpEmbed(
        interaction.client,
        totalCategories,
        totalCommands,
      );
      const dropdownRow = getCategoryDropdown(state.dropdownOptions, 0);
      await editSafe(interaction, {
        embeds: [mainEmbed],
        components: [dropdownRow],
      });
    },
    { type: 'custom' },
  );

  components.push(
    new ButtonBuilder()
      .setCustomId(backId)
      .setLabel('Back to Menu')
      .setStyle(ButtonStyle.Secondary),
  );

  return components.length > 0
    ? new ActionRowBuilder<ButtonBuilder>().addComponents(components)
    : null;
}

// interactive slash /help command discovering .ts command modules with plain embeds
export default {
  data: new SlashCommandBuilder()
    .setName('help')
    .setContexts([0, 2])
    .setDescription('Lists all available slash commands by category.'),
  cooldown: 30,
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      const slashFolderPath = path.join(__dirname, '../../slash');
      const commandFolders = fs
        .readdirSync(slashFolderPath)
        .filter((file) => fs.statSync(path.join(slashFolderPath, file)).isDirectory());

      const categories: Record<string, SlashHelpEntry[]> = {};
      for (const folder of commandFolders) {
        const commandFiles = fs
          .readdirSync(path.join(slashFolderPath, folder))
          .filter((file) => file.endsWith('.ts') || file.endsWith('.js'));

        const cmds: SlashHelpEntry[] = [];
        for (const file of commandFiles) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const rawModule = require(path.join(slashFolderPath, folder, file)) as LoadedSlashModule;
            const command = rawModule.default ?? rawModule;
            const name = command.data?.name;
            if (typeof name === 'string' && name.length > 0) {
              cmds.push({
                name: `/${name}`,
                description:
                  typeof command.data?.description === 'string' && command.data.description.length > 0
                    ? command.data.description
                    : 'No description provided',
              });
            }
          } catch (error: unknown) {
            logger.error(
              `[Slash:help] error loading command file ${file} in folder ${folder}: ${formatErrorMessage(error)}`,
            );
          }
        }
        if (cmds.length > 0) {
          categories[folder] = cmds;
        }
      }

      const dropdownOptions = Object.keys(categories).map((cat) => {
        const cmdCount = categories[cat].length;
        return {
          label: `${cat.charAt(0).toUpperCase()}${cat.slice(1)}`,
          description: `${String(cmdCount)} command${cmdCount !== 1 ? 's' : ''} available`,
          value: cat,
        };
      });

      if (dropdownOptions.length === 0) {
        await interaction.reply({
          content: 'No commands available.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const totalCategories = dropdownOptions.length;
      const totalCommands = Object.values(categories).reduce(
        (acc, cmds) => acc + cmds.length,
        0,
      );

      const mainEmbed = buildMainSlashHelpEmbed(
        interaction.client,
        totalCategories,
        totalCommands,
      );
      const dropdownRow = getCategoryDropdown(dropdownOptions, 0);

      await interaction.reply({
        embeds: [mainEmbed],
        components: [dropdownRow],
      });

      const replyMsg = await interaction.fetchReply();
      helpState.set(replyMsg.id, {
        currentCategory: null,
        commandPage: 0,
        categories,
        dropdownOptions,
        commandsPerPage: 10,
      });

      const collector = replyMsg.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        time: 300_000,
      });

      collector.on('collect', (i) => {
        void (async () => {
          try {
            if (i.user.id !== interaction.user.id) {
              await i.reply({
                content: 'You cannot use this help menu.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            if (i.customId === 'help-category-select') {
              const state = helpState.get(replyMsg.id);
              if (state === undefined) {
                return;
              }
              const chosenCategory = i.values[0];
              state.currentCategory = chosenCategory;
              state.commandPage = 0;
              const cmds = Object.prototype.hasOwnProperty.call(state.categories, chosenCategory)
                ? state.categories[chosenCategory]
                : [];
              const totalPages = Math.max(1, Math.ceil(cmds.length / state.commandsPerPage));
              const commandEmbed = getCategoryCommandEmbed(
                chosenCategory,
                cmds,
                state.commandPage,
                state.commandsPerPage,
                interaction.client,
              );
              const paginationRow = await createCommandPaginationRow(
                replyMsg.id,
                state.commandPage,
                totalPages,
                interaction.user.id,
              );
              await i.update({
                embeds: [commandEmbed],
                components: paginationRow !== null ? [paginationRow] : [],
              });
            }
          } catch (collectErr: unknown) {
            logger.error(
              `[Slash:help] collector interaction error: ${formatErrorMessage(collectErr)}`,
            );
          }
        })();
      });

      collector.on('end', () => {
        void (async () => {
          try {
            await replyMsg.edit({ components: [] });
          } catch (endErr: unknown) {
            const code = getDiscordErrorCode(endErr);
            if (code !== 10008 && code !== 50001 && code !== 50013) {
              logger.error(
                `[Slash:help] error editing reply on collector end: ${formatErrorMessage(endErr)}`,
              );
            }
          } finally {
            helpState.delete(replyMsg.id);
          }
        })();
      });
    } catch (error: unknown) {
      logger.error(`[Slash:help] error executing slash help command: ${formatErrorMessage(error)}`);
      if (!interaction.deferred && !interaction.replied) {
        await interaction.reply({
          content: 'Something went wrong while executing the help command.',
          flags: MessageFlags.Ephemeral,
        });
      } else {
        await interaction.editReply({
          content: 'Something went wrong while executing the help command.',
        });
      }
    }
  },
};
