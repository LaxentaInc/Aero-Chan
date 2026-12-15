import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Collection,
  Interaction,
  MessageFlags,
  RepliableInteraction,
} from 'discord.js';
import { ExtendedClient } from '../types/client';
import { logger } from '../utils/logger';
import { handleButton, hasButtonHandler } from '../handlers/buttonHandler';

const DEBUG_MODE = process.env.AERO_INTERACTION_DEBUG === '1';

function debugLog(type: 'debug' | 'info' | 'error' | 'warn', message: string): void {
  if (DEBUG_MODE || type === 'error') {
    switch (type) {
      case 'debug':
        logger.debug(`[DEBUG] ${message}`);
        break;
      case 'info':
        logger.info(`[INFO] ${message}`);
        break;
      case 'error':
        logger.error(`[ERROR] ${message}`);
        break;
      case 'warn':
        logger.warn(`[WARN] ${message}`);
        break;
    }
  }
}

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

const cooldowns = new Collection<string, number>();
const COOLDOWN_DURATION = 3000;

export default {
  name: 'interactionCreate',
  async execute(interaction: Interaction, client: ExtendedClient): Promise<void> {
    debugLog('debug', `New interaction received - Type: ${String(interaction.type)}`);
    debugLog('debug', `User: ${interaction.user.tag} (${interaction.user.id})`);
    debugLog(
      'debug',
      `Guild: ${interaction.guild?.name ?? 'DM'} (${interaction.guild?.id ?? 'N/A'})`,
    );

    const channelName =
      interaction.channel !== null && 'name' in interaction.channel
        ? String(interaction.channel.name)
        : 'Unknown';
    debugLog('debug', `Channel: ${channelName} (${interaction.channel?.id ?? 'N/A'})`);

    if (DEBUG_MODE) {
      debugLog(
        'debug',
        `Available commands: ${Array.from(client.slashCommands.keys()).join(', ')}`,
      );
    }

    try {
      if (interaction.isButton()) {
        // route persistent buttons, prefix-routed panels/alerts, and dynamic quote buttons
        if (!hasButtonHandler(interaction.customId)) {
          debugLog(
            'info',
            `Button ${interaction.customId} is not registered as persistent. Skipping global handling.`,
          );
          return;
        }
        debugLog('info', `Button interaction triggered - CustomID: ${interaction.customId}`);
        await handleButtonInteraction(interaction);
      } else if (interaction.isStringSelectMenu()) {
        if (interaction.customId.startsWith('quote_')) {
          const { handleQuoteButton } = await import('../handlers/quote/QuoteContext');
          await handleQuoteButton(interaction);
        }
      } else if (interaction.isContextMenuCommand()) {
        // check context menu before chat input command checks
        debugLog(
          'info',
          `Context menu interaction triggered - Command: ${interaction.commandName}`,
        );
        const lookupKey = interaction.commandName.toLowerCase();
        const command = client.slashCommands.get(lookupKey);
        if (command === undefined) {
          debugLog('warn', `Context menu command not found: ${interaction.commandName}`);
          await replySafe(interaction, `Command "${interaction.commandName}" not found.`);
          return;
        }
        try {
          const perfStart = performance.now();
          await command.execute(
            interaction as unknown as Parameters<typeof command.execute>[0],
            client,
          );
          const perfEnd = performance.now();
          logger.info(
            `[Performance] Context Menu "${interaction.commandName}" executed by ${interaction.user.tag} (${interaction.user.id}) in ${(perfEnd - perfStart).toFixed(2)}ms`,
          );
          debugLog('debug', `Context menu executed for command: ${interaction.commandName}`);
        } catch (error: unknown) {
          debugLog(
            'error',
            `Context menu error for "${interaction.commandName}": ${formatErrorMessage(error)}`,
          );
          await replySafe(interaction, 'An error occurred while processing this action.');
        }
      } else if (interaction.isChatInputCommand()) {
        debugLog('info', `Command interaction triggered - Command: ${interaction.commandName}`);
        debugLog(
          'debug',
          `Command options: ${JSON.stringify(interaction.options.data)}`,
        );
        const perfStart = performance.now();
        await handleCommandInteraction(interaction, client);
        const perfEnd = performance.now();
        logger.info(
          `[Performance] Slash Command "/${interaction.commandName}" executed by ${interaction.user.tag} (${interaction.user.id}) in ${(perfEnd - perfStart).toFixed(2)}ms`,
        );
      } else if (interaction.isAutocomplete()) {
        debugLog('info', `Autocomplete interaction triggered - Command: ${interaction.commandName}`);
        const command = client.slashCommands.get(interaction.commandName);
        if (command?.autocomplete === undefined) return;
        try {
          await command.autocomplete(interaction);
          debugLog('debug', `Autocomplete executed for command: ${interaction.commandName}`);
        } catch (error: unknown) {
          debugLog(
            'error',
            `Autocomplete error for "${interaction.commandName}": ${formatErrorMessage(error)}`,
          );
        }
      } else {
        debugLog('warn', `Unhandled interaction type received: ${String(interaction.type)}`);
      }
    } catch (error: unknown) {
      if (getDiscordErrorCode(error) === 10062) {
        debugLog('warn', `Interaction took too long to respond (10062): ${interaction.id}`);
        return;
      }
      const stack = error instanceof Error && error.stack !== undefined ? error.stack : '';
      debugLog(
        'error',
        `Error in interactionCreate handler: ${formatErrorMessage(error)}\nStack: ${stack}`,
      );
      if (!interaction.isAutocomplete()) {
        await replySafe(interaction, 'An unexpected error occurred. Please try again later.');
      }
    }
  },
};

async function handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
  const { customId, user } = interaction;
  debugLog('debug', `Processing button interaction - CustomID: ${customId}`);
  debugLog('debug', `Button pressed by user: ${user.tag} (${user.id})`);

  const cooldownKey = `${customId}-${user.id}`;
  if (isOnCooldown(cooldownKey)) {
    debugLog('info', `Cooldown active for user ${user.tag} on button ${customId}`);
    await replySafe(interaction, 'You are clicking too quickly! Please wait a moment.');
    return;
  }
  setCooldown(cooldownKey);
  debugLog('debug', `Cooldown set for key: ${cooldownKey}`);

  try {
    if (customId.startsWith('quote_')) {
      const { handleQuoteButton } = await import('../handlers/quote/QuoteContext');
      await handleQuoteButton(interaction);
      return;
    }

    if (!hasButtonHandler(customId)) {
      debugLog('warn', `No handler found for button: ${customId}`);
      return;
    }

    debugLog('debug', `Executing button handler for ${customId}`);
    await handleButton(interaction);
    debugLog('info', `Button interaction completed successfully - CustomID: ${customId}`);
  } catch (error: unknown) {
    const stack = error instanceof Error && error.stack !== undefined ? error.stack : '';
    debugLog(
      'error',
      `Button handler error for "${customId}": ${formatErrorMessage(error)}\nStack: ${stack}`,
    );
    await replySafe(interaction, 'An error occurred while processing your request.');
  }
}

async function handleCommandInteraction(
  interaction: ChatInputCommandInteraction,
  client: ExtendedClient,
): Promise<void> {
  const { commandName } = interaction;
  debugLog('debug', `Processing command interaction - Command: ${commandName}`);
  debugLog('debug', `Command executed by user: ${interaction.user.tag} (${interaction.user.id})`);

  const ignoredCommands = ['generate', 'placeholder1', 'placeholder2'];
  if (ignoredCommands.includes(commandName)) {
    debugLog('info', `Command "${commandName}" is ignored by this bot instance.`);
    return;
  }

  try {
    const command = client.slashCommands.get(commandName);
    if (command === undefined) {
      debugLog('warn', `Command not found: ${commandName}`);
      await replySafe(interaction, `Command "${commandName}" not found.`);
      return;
    }
    debugLog('debug', `Executing command handler for ${commandName}`);
    await command.execute(interaction, client);
    debugLog('info', `Command executed successfully: ${commandName}`);
  } catch (error: unknown) {
    const stack = error instanceof Error && error.stack !== undefined ? error.stack : '';
    debugLog(
      'error',
      `Command handler error for "${commandName}": ${formatErrorMessage(error)}\nStack: ${stack}`,
    );
    await replySafe(interaction, 'An error occurred while executing the command.');
  }
}

async function replySafe(interaction: RepliableInteraction, content: string): Promise<void> {
  debugLog('debug', `Attempting safe reply - Content: ${content.slice(0, 50)}...`);
  try {
    if (!interaction.deferred && !interaction.replied) {
      debugLog('debug', 'Sending new ephemeral reply');
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral,
      });
    } else if (interaction.deferred) {
      debugLog('debug', 'Sending followup message');
      await interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      debugLog('debug', 'Editing existing reply');
      await interaction.editReply({
        content,
      });
    }
  } catch (error: unknown) {
    const code = getDiscordErrorCode(error);
    if (code === 10008 || code === 10062) {
      logger.warn(
        `[WARN] Reply skipped for interaction ${interaction.id} (Discord code ${String(code)}): ${formatErrorMessage(error)}`,
      );
      return;
    }
    debugLog('error', `Reply failed: ${formatErrorMessage(error)}`);
  }
}

function isOnCooldown(cooldownKey: string): boolean {
  const status = cooldowns.has(cooldownKey);
  debugLog('debug', `Cooldown check - Key: ${cooldownKey}, Status: ${String(status)}`);
  return status;
}

function setCooldown(cooldownKey: string): void {
  debugLog(
    'debug',
    `Setting cooldown - Key: ${cooldownKey}, Duration: ${String(COOLDOWN_DURATION)}ms`,
  );
  cooldowns.set(cooldownKey, Date.now());
  setTimeout(() => {
    cooldowns.delete(cooldownKey);
    debugLog('debug', `Cooldown expired - Key: ${cooldownKey}`);
  }, COOLDOWN_DURATION);
}
