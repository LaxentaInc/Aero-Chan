import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { REST } from '@discordjs/rest';
import { Routes } from 'discord-api-types/v9';
import { green, blue, red, yellow } from 'colorette';
import axios from 'axios';
import 'dotenv/config';
import { logger } from '../utils/logger';
import type { ExtendedClient, PrefixCommandEntry, SlashCommandEntry } from '../types/client';

// align global axios user-agent across handlers and index.js
axios.defaults.headers.common['User-Agent'] = 'AeroBot/1.0 (https://colorwall.xyz)';

const COMMAND_CACHE_FILE = './.commandCache.json';
const environment = process.env.NODE_ENV ?? 'production';

interface CommandCachePayload {
  hash: string;
  commands: Record<string, unknown>[];
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unwrapModule(rawModule: unknown): unknown {
  if (typeof rawModule === 'object' && rawModule !== null && 'default' in rawModule) {
    return rawModule.default;
  }
  return rawModule;
}

// recursively loads prefix, slash, or context commands from disk into the target map/collection
function loadCommandsRecursive(
  directory: string,
  commandCollection: Map<string, PrefixCommandEntry | SlashCommandEntry>,
): void {
  if (!fs.existsSync(directory)) {
    logger.warn(`[CommandHandler] directory not found: ${directory}`);
    return;
  }

  const files = fs.readdirSync(directory, { withFileTypes: true });
  for (const file of files) {
    const fullPath = path.resolve(directory, file.name);
    if (file.isDirectory()) {
      loadCommandsRecursive(fullPath, commandCollection);
      continue;
    }

    if (!file.name.endsWith('.ts')) {
      continue;
    }

    try {
      const resolvedPath = require.resolve(fullPath);
      Reflect.deleteProperty(require.cache, resolvedPath);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rawCommand: unknown = require(fullPath);
      const unwrapped = unwrapModule(rawCommand);
      if (typeof unwrapped !== 'object' || unwrapped === null) {
        logger.error(`[CommandHandler] invalid module export in: ${fullPath}`);
        continue;
      }
      const command = unwrapped as Partial<PrefixCommandEntry & SlashCommandEntry>;

      const rawDataName =
        typeof command.data?.name === 'string' ? command.data.name : undefined;
      const rawPrefixName = typeof command.name === 'string' ? command.name : undefined;
      const commandName = rawDataName ?? rawPrefixName;

      if (commandName === undefined || commandName.trim().length === 0) {
        logger.error(`[CommandHandler] command name missing in: ${fullPath}`);
        continue;
      }

      commandCollection.set(
        commandName.toLowerCase(),
        command as PrefixCommandEntry | SlashCommandEntry,
      );
      if (rawDataName === undefined && Array.isArray(command.aliases)) {
        for (const alias of command.aliases) {
          if (typeof alias === 'string' && alias.trim().length > 0) {
            commandCollection.set(
              alias.toLowerCase(),
              command as PrefixCommandEntry | SlashCommandEntry,
            );
          }
        }
      }

      console.info(
        rawDataName !== undefined
          ? blue(`Loaded slash command: ${commandName}`)
          : green(`Loaded prefix command: ${commandName}`),
      );
    } catch (error: unknown) {
      logger.error(`[CommandHandler] failed to load command ${fullPath}: ${formatErrorMessage(error)}`);
    }
  }
}

function readCommandCache(): CommandCachePayload | null {
  if (!fs.existsSync(COMMAND_CACHE_FILE)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(COMMAND_CACHE_FILE, 'utf8');
    return JSON.parse(raw) as CommandCachePayload;
  } catch (error: unknown) {
    logger.error(`[CommandHandler] error reading command cache: ${formatErrorMessage(error)}`);
    return null;
  }
}

function writeCommandCache(data: CommandCachePayload): void {
  try {
    fs.writeFileSync(COMMAND_CACHE_FILE, JSON.stringify(data), 'utf8');
    console.info(green('Command cache updated.'));
  } catch (error: unknown) {
    logger.error(`[CommandHandler] error writing command cache: ${formatErrorMessage(error)}`);
  }
}

// registers slash and context-menu commands with discord rest api when the serialized hash changes
async function registerSlashCommands(
  slashCommands: Map<string, SlashCommandEntry>,
  clientId: string | undefined,
  guildId: string | undefined,
): Promise<void> {
  const token = process.env.DISCORD_TOKEN;
  if (token === undefined || token.trim().length === 0) {
    logger.warn('[CommandHandler] skipping slash registration because DISCORD_TOKEN is missing');
    return;
  }
  if (clientId === undefined || clientId.trim().length === 0) {
    logger.warn('[CommandHandler] skipping slash registration because CLIENT_ID is missing');
    return;
  }

  const rest = new REST({ version: '9' }).setToken(token);
  const commands = Array.from(slashCommands.values())
    .filter((cmd) => typeof cmd.data.toJSON === 'function')
    .map((cmd) => cmd.data.toJSON?.() ?? {});

  const commandHash = crypto.createHash('sha256').update(JSON.stringify(commands)).digest('hex');
  const cachedData = readCommandCache();
  if (cachedData !== null && cachedData.hash === commandHash) {
    console.info(yellow('No changes detected in slash commands. Skipping registration.'));
    return;
  }

  try {
    console.info(yellow('Refreshing slash commands...'));
    if (environment === 'development' && guildId !== undefined && guildId.trim().length > 0) {
      await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
        body: commands,
      });
      console.info(green(`Guild-specific slash commands registered for guild: ${guildId}`));
    } else {
      await rest.put(Routes.applicationCommands(clientId), {
        body: commands,
      });
      console.info(green('Global slash commands registered.'));
    }
    writeCommandCache({ hash: commandHash, commands });
  } catch (error: unknown) {
    logger.error(`[CommandHandler] error registering slash commands: ${formatErrorMessage(error)}`);
  }
}

// loads all prefix, slash, and context commands onto the extended client
async function loadAllCommands(client: ExtendedClient): Promise<void> {
  try {
    console.info(yellow('Loading all commands...'));
    const prefixCollection = client.prefixCommands as unknown as Map<string, PrefixCommandEntry | SlashCommandEntry>;
    const slashCollection = client.slashCommands as unknown as Map<string, PrefixCommandEntry | SlashCommandEntry>;

    slashCollection.clear();
    prefixCollection.clear();

    const prefixBase = path.resolve(__dirname, '../commands/prefix');
    const slashBase = path.resolve(__dirname, '../commands/slash');
    const contextBase = path.resolve(__dirname, '../commands/context');

    loadCommandsRecursive(prefixBase, prefixCollection);
    loadCommandsRecursive(slashBase, slashCollection);
    loadCommandsRecursive(contextBase, slashCollection);

    console.info(green(`Prefix commands loaded: ${String(prefixCollection.size)}`));
    console.info(green(`Slash commands loaded: ${String(slashCollection.size)}`));

    if (slashCollection.size > 0) {
      await registerSlashCommands(
        client.slashCommands,
        process.env.CLIENT_ID,
        process.env.GUILD_ID,
      );
    }

    console.info(green('All commands loaded successfully.'));
  } catch (error: unknown) {
    logger.error(red(`[CommandHandler] error loading commands: ${formatErrorMessage(error)}`));
  }
}

// executes a slash command safely and surfaces failures without swallowing reply errors
async function handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    const extClient = interaction.client as ExtendedClient;
    const command = extClient.slashCommands.get(interaction.commandName);
    if (command === undefined) {
      throw new Error(`Command "${interaction.commandName}" not found.`);
    }
    await command.execute(interaction, extClient);
  } catch (error: unknown) {
    logger.error(
      `[CommandHandler] error executing "${interaction.commandName}": ${formatErrorMessage(error)}`,
    );
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.reply({
          content: 'An error occurred while executing this command.',
          flags: MessageFlags.Ephemeral,
        });
      } catch (replyError: unknown) {
        logger.error(
          `[CommandHandler] failed to send error reply for "${interaction.commandName}": ${formatErrorMessage(replyError)}`,
        );
      }
    }
  }
}

export { loadAllCommands, handleCommand };
export default {
  loadAllCommands,
  handleCommand,
};
