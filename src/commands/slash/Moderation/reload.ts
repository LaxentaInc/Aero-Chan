import fs from 'fs';
import path from 'path';
import {
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import type {
  ExtendedClient,
  PrefixCommandEntry,
  SlashCommandEntry,
} from '../../../types/client';
import { logger } from '../../../utils/logger';

// resolve owner id dynamically at execution time so dotenv loading order never causes stale mismatches
function getOwnerId(): string {
  return process.env.OWNER_ID ?? '953527567808356404';
}

interface FoundCommandFile {
  path: string;
  relativePath: string;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unwrapCommandModule(rawModule: unknown): unknown {
  if (typeof rawModule === 'object' && rawModule !== null && 'default' in rawModule) {
    return rawModule.default;
  }
  return rawModule;
}

function findCommandFile(
  baseDir: string,
  dir: string,
  cmdName: string,
): FoundCommandFile | null {
  const items = fs.readdirSync(dir);
  const targetLower = cmdName.toLowerCase();

  for (const item of items) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      const found = findCommandFile(baseDir, fullPath, cmdName);
      if (found !== null) {
        return found;
      }
    } else if (
      item.toLowerCase() === `${targetLower}.ts` ||
      item.toLowerCase() === `${targetLower}.js`
    ) {
      return {
        path: fullPath,
        relativePath: path.relative(baseDir, fullPath),
      };
    }
  }
  return null;
}

function fuzzySearchCommandFiles(
  baseDir: string,
  dir: string,
  cmdName: string,
): FoundCommandFile[] {
  const items = fs.readdirSync(dir);
  const matches: FoundCommandFile[] = [];
  const queryLower = cmdName.toLowerCase();

  for (const item of items) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      matches.push(...fuzzySearchCommandFiles(baseDir, fullPath, cmdName));
    } else if (
      item.toLowerCase().includes(queryLower) &&
      (item.endsWith('.ts') || item.endsWith('.js'))
    ) {
      matches.push({
        path: fullPath,
        relativePath: path.relative(baseDir, fullPath),
      });
    }
  }

  return matches;
}

// developer-only hot-reload for .ts/.js slash and prefix command modules
export default {
  data: new SlashCommandBuilder()
    .setName('reload')
    .setDescription('Reloads a specific command without restarting (developer only)')
    .setIntegrationTypes(0, 1)
    .setContexts(0, 1, 2)
    .addStringOption((option) =>
      option
        .setName('type')
        .setDescription("Choose command type: 'slash' or 'prefix'")
        .setRequired(true)
        .addChoices(
          { name: 'Slash Command', value: 'slash' },
          { name: 'Prefix Command', value: 'prefix' },
        ),
    )
    .addStringOption((option) =>
      option
        .setName('command')
        .setDescription('The command name to reload')
        .setRequired(true),
    ),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.user.id !== getOwnerId()) {
      await interaction.reply({
        content: 'Only the bot developer can use this command.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const type = interaction.options.getString('type', true);
    const commandName = interaction.options.getString('command', true);

    await interaction.deferReply({
      flags: MessageFlags.Ephemeral,
    });

    try {
      const extClient = interaction.client as ExtendedClient;
      const baseDir = path.join(__dirname, '..', '..', type);
      if (!fs.existsSync(baseDir)) {
        throw new Error(`Base directory not found: ${baseDir}`);
      }

      let foundCommand = findCommandFile(baseDir, baseDir, commandName);

      if (foundCommand === null) {
        const fuzzyMatches = fuzzySearchCommandFiles(baseDir, baseDir, commandName);
        if (fuzzyMatches.length === 1) {
          foundCommand = fuzzyMatches[0];
        } else if (fuzzyMatches.length > 1) {
          const matchList = fuzzyMatches
            .map((cmd) => `\`${path.basename(cmd.path, path.extname(cmd.path))}\``)
            .join(', ');
          await interaction.editReply({
            content: `Multiple commands matched your query: ${matchList}.\nPlease be more specific.`,
          });
          return;
        }
      }

      if (foundCommand === null) {
        await interaction.editReply({
          content: `Command \`${commandName}\` not found.`,
        });
        return;
      }

      const resolvedPath = require.resolve(foundCommand.path);
      Reflect.deleteProperty(require.cache, resolvedPath);

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rawModule: unknown = require(foundCommand.path);
      const unwrapped = unwrapCommandModule(rawModule);
      if (typeof unwrapped !== 'object' || unwrapped === null) {
        throw new Error(`Failed to unwrap exported module at ${foundCommand.relativePath}`);
      }
      const reloaded = unwrapped as Partial<SlashCommandEntry & PrefixCommandEntry>;

      if (type === 'slash') {
        if (
          typeof reloaded.data?.name !== 'string' ||
          typeof reloaded.execute !== 'function'
        ) {
          throw new Error(
            "The slash command file is missing required properties ('data.name' or 'execute').",
          );
        }

        const slashEntry = reloaded as SlashCommandEntry;
        const commandKey = slashEntry.data.name.toLowerCase();
        extClient.slashCommands.delete(commandName.toLowerCase());
        extClient.slashCommands.set(commandKey, slashEntry);

        const application = interaction.client.application;
        const appCommands = await application.commands.fetch();
        const registered = appCommands.find((cmd) => cmd.name === slashEntry.data.name);
        if (registered !== undefined) {
          await application.commands.delete(registered.id);
          logger.info(`[Reload] deleted old registered slash command: ${slashEntry.data.name}`);
        }
        if (typeof slashEntry.data.toJSON === 'function') {
          await application.commands.create(
            slashEntry.data.toJSON() as unknown as Parameters<typeof application.commands.create>[0],
          );
          logger.info(`[Reload] registered new slash command: ${slashEntry.data.name}`);
        }

        await interaction.editReply({
          content: `Successfully reloaded slash command \`${slashEntry.data.name}\`.\nPath: \`.../${type}/${foundCommand.relativePath}\``,
        });
      } else {
        if (typeof reloaded.name !== 'string' || typeof reloaded.execute !== 'function') {
          throw new Error(
            "The prefix command file is missing required properties ('name' or 'execute').",
          );
        }

        const prefixEntry = reloaded as PrefixCommandEntry;
        const commandKey = prefixEntry.name.toLowerCase();
        extClient.prefixCommands.delete(commandName.toLowerCase());
        extClient.prefixCommands.set(commandKey, prefixEntry);
        if (Array.isArray(prefixEntry.aliases)) {
          for (const alias of prefixEntry.aliases) {
            if (typeof alias === 'string' && alias.trim().length > 0) {
              extClient.prefixCommands.set(alias.toLowerCase(), prefixEntry);
            }
          }
        }

        await interaction.editReply({
          content: `Successfully reloaded prefix command \`${prefixEntry.name}\`.\nPath: \`.../${type}/${foundCommand.relativePath}\``,
        });
      }

      logger.info(`[Reload] ${interaction.user.tag} reloaded ${type}/${foundCommand.relativePath}`);
    } catch (error: unknown) {
      const message = formatErrorMessage(error);
      const stack = error instanceof Error && error.stack !== undefined ? error.stack : '';
      logger.error(`[Command Reload] error: ${message}`);
      await interaction.editReply({
        content: `Error reloading command.\nMessage: ${message}\n\`\`\`js\n${stack.slice(0, 1500)}\n\`\`\``,
      });
    }
  },
};
