import fs from 'fs';
import path from 'path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Client,
  ComponentType,
  EmbedBuilder,
  Message,
  MessageFlags,
  StringSelectMenuBuilder,
  TextChannel,
} from 'discord.js';
import { registerButton } from '../../../handlers/buttonHandler';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

interface HelpCommandEntry {
  name: string;
  description: string;
}

interface HelpMenuState {
  currentCategory: string | null;
  commandPage: number;
  categories: Record<string, HelpCommandEntry[]>;
  dropdownOptions: { label: string; description: string; value: string }[];
  commandsPerPage: number;
}

interface LoadedPrefixCommandModule {
  name?: string;
  description?: string;
  default?: LoadedPrefixCommandModule;
}

const helpState = new Map<string, HelpMenuState>();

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
        logger.warn(`[Prefix:help] deferUpdate skipped (code ${String(code)})`);
        return;
      }
      logger.error(`[Prefix:help] deferUpdate failed: ${formatErrorMessage(error)}`);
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
      logger.warn(`[Prefix:help] editReply skipped (code ${String(code)})`);
      return;
    }
    logger.error(`[Prefix:help] editReply failed: ${formatErrorMessage(error)}`);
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
    .setPlaceholder('Select a category...')
    .addOptions(options);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildMainHelpEmbed(client: Client): EmbedBuilder {
  const iconUrl = client.user?.displayAvatarURL();
  return createPlainEmbed({
    title: 'Help Menu',
    description:
      'Select a category from the dropdown to view prefix commands.\n' +
      'For interactive controls inside Discord, use `/automod panel`, `/antiraid panel`, `/help`, or mention `@Aero`.\n' +
      'Product website: https://colorwall.xyz (no bot website/dashboard for now).',
    footer:
      iconUrl !== undefined
        ? { text: 'Use /help to view slash commands', iconURL: iconUrl }
        : 'Use /help to view slash commands',
    timestamp: true,
  });
}

function getCategoryCommandEmbed(
  categoryName: string,
  cmds: HelpCommandEntry[],
  commandPage: number,
  commandsPerPage: number,
  client: Client,
): EmbedBuilder {
  const totalPages = Math.max(1, Math.ceil(cmds.length / commandsPerPage));
  const iconUrl = client.user?.displayAvatarURL();
  const pageCommands = cmds.slice(
    commandPage * commandsPerPage,
    (commandPage + 1) * commandsPerPage,
  );

  return createPlainEmbed({
    title: `Help - ${categoryName.charAt(0).toUpperCase()}${categoryName.slice(1)} Commands`,
    fields: pageCommands.map((cmd) => ({
      name: cmd.name,
      value: cmd.description,
      inline: false,
    })),
    footer:
      iconUrl !== undefined
        ? {
            text: `Page ${String(commandPage + 1)} of ${String(totalPages)} | Use /help to view slash commands`,
            iconURL: iconUrl,
          }
        : `Page ${String(commandPage + 1)} of ${String(totalPages)} | Use /help to view slash commands`,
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
      const mainEmbed = buildMainHelpEmbed(interaction.client);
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
      .setLabel('Back')
      .setStyle(ButtonStyle.Secondary),
  );

  return components.length > 0
    ? new ActionRowBuilder<ButtonBuilder>().addComponents(components)
    : null;
}

// interactive category-based prefix help menu using plain embeds and safe collector cleanup
export default {
  name: 'help',
  cooldown: 30,
  description: 'Lists all available prefix commands by category.',
  async execute(message: Message): Promise<void> {
    try {
      const prefixFolderPath = path.join(__dirname, '../../prefix');
      const commandFolders = fs
        .readdirSync(prefixFolderPath)
        .filter((file) => fs.statSync(path.join(prefixFolderPath, file)).isDirectory());

      const categories: Record<string, HelpCommandEntry[]> = {};
      for (const folder of commandFolders) {
        const commandFiles = fs
          .readdirSync(path.join(prefixFolderPath, folder))
          .filter((file) => file.endsWith('.js') || file.endsWith('.ts'));

        const cmds: HelpCommandEntry[] = [];
        for (const file of commandFiles) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const rawModule = require(path.join(prefixFolderPath, folder, file)) as LoadedPrefixCommandModule;
            const command = rawModule.default ?? rawModule;
            if (
              typeof command.name === 'string' &&
              command.name.length > 0 &&
              typeof command.description === 'string' &&
              command.description.length > 0
            ) {
              cmds.push({
                name: command.name,
                description: command.description,
              });
            }
          } catch (error: unknown) {
            logger.error(
              `[Prefix:help] error loading command file ${file} in folder ${folder}: ${formatErrorMessage(error)}`,
            );
          }
        }
        if (cmds.length > 0) {
          categories[folder] = cmds;
        }
      }

      const dropdownOptions = Object.keys(categories).map((cat) => ({
        label: cat.charAt(0).toUpperCase() + cat.slice(1),
        description: `View commands in the ${cat} category.`,
        value: cat,
      }));

      if (dropdownOptions.length === 0) {
        await message.reply('No commands available.');
        return;
      }

      const mainEmbed = buildMainHelpEmbed(message.client);
      const dropdownRow = getCategoryDropdown(dropdownOptions, 0);

      const helpMessage: Message =
        message.channel.isTextBased() && !message.channel.isDMBased()
          ? await (message.channel as TextChannel).send({
              embeds: [mainEmbed],
              components: [dropdownRow],
            })
          : await message.reply({
              embeds: [mainEmbed],
              components: [dropdownRow],
            });

      helpState.set(helpMessage.id, {
        currentCategory: null,
        commandPage: 0,
        categories,
        dropdownOptions,
        commandsPerPage: 20,
      });

      const collector = helpMessage.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        time: 300_000,
      });

      collector.on('collect', (interaction) => {
        void (async () => {
          try {
            if (interaction.user.id !== message.author.id) {
              await interaction.reply({
                content: 'You cannot use this help menu.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }

            if (interaction.customId === 'help-category-select') {
              const state = helpState.get(helpMessage.id);
              if (state === undefined) {
                return;
              }
              const chosenCategory = interaction.values[0];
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
                message.client,
              );
              const paginationRow = await createCommandPaginationRow(
                helpMessage.id,
                state.commandPage,
                totalPages,
                message.author.id,
              );

              await interaction.update({
                embeds: [commandEmbed],
                components: paginationRow !== null ? [paginationRow] : [],
              });
            }
          } catch (collectErr: unknown) {
            logger.error(
              `[Prefix:help] collector interaction error: ${formatErrorMessage(collectErr)}`,
            );
          }
        })();
      });

      collector.on('end', () => {
        void (async () => {
          try {
            await helpMessage.edit({ components: [] });
          } catch (endErr: unknown) {
            const code = getDiscordErrorCode(endErr);
            if (code !== 10008 && code !== 50001 && code !== 50013) {
              logger.error(
                `[Prefix:help] failed clearing components on collector end: ${formatErrorMessage(endErr)}`,
              );
            }
          } finally {
            helpState.delete(helpMessage.id);
          }
        })();
      });
    } catch (error: unknown) {
      logger.error(`[Prefix:help] error executing help command: ${formatErrorMessage(error)}`);
      await message.reply('Something went wrong while executing the help command.');
    }
  },
};
