import { Collection, MessageFlags, Interaction } from "discord.js";
import { ExtendedClient } from "../types/client";
import { logger } from "../utils/logger";
import { handleButton, handlers } from "../handlers/buttonHandler";
import { handleCommand } from "../handlers/commandHandler";
// Debug mode configuration
const DEBUG_MODE = false; // Set to true to enable detailed logging

// Utility function for conditional logging
const debugLog = (type: any, message: any) => {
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
};
const cooldowns = new Collection();
const COOLDOWN_DURATION = 3000; // 3 seconds
export default {
  name: 'interactionCreate',
  async execute(interaction: Interaction, client: ExtendedClient) {
    debugLog('debug', `New interaction received - Type: ${interaction.type}`);
    debugLog('debug', `User: ${interaction.user.tag} (${interaction.user.id})`);
    debugLog('debug', `Guild: ${interaction.guild?.name || 'DM'} (${interaction.guild?.id || 'N/A'})`);
    debugLog('debug', `Channel: ${(interaction.channel as any)?.name || 'Unknown'} (${interaction.channel?.id || 'N/A'})`);
    if (DEBUG_MODE) {
      debugLog('debug', `Available commands: ${Array.from(client.slashCommands.keys()).join(', ')}`);
    }
    try {
      if (interaction.isButton()) {
        // only handle buttons that are registered persistently OR are special dynamic handlers (quote_)
        if (!handlers.has(interaction.customId) && !interaction.customId.startsWith('quote_')) {
          debugLog('info', `Button ${interaction.customId} is not registered as persistent. Skipping global handling.`);
          return;
        }
        debugLog('info', `Button interaction triggered - CustomID: ${interaction.customId}`);
        await handleButtonInteraction(interaction, client);
      } else if (interaction.isStringSelectMenu()) {
        if (interaction.customId.startsWith('quote_')) {
          const { handleQuoteButton } = require('../handlers/quote/QuoteContext');
          await handleQuoteButton(interaction);
        }
      } else if (interaction.isContextMenuCommand()) {
        // Check context menu BEFORE isCommand()
        debugLog('info', `Context menu interaction triggered - Command: ${interaction.commandName}`);
        const lookupKey = interaction.commandName.toLowerCase();
        const command = client.slashCommands.get(lookupKey) as any;
        if (!command) {
          debugLog('warn', `Context menu command not found: ${interaction.commandName}`);
          return await interaction.reply({
            content: `Command "${interaction.commandName}" not found.`,
            flags: 64
          }).catch(() => {});
        }
        try {
          const perfStart = performance.now();
          await command.execute(interaction, client);
          const perfEnd = performance.now();
          logger.info(`⏱️ [Performance] Context Menu "${interaction.commandName}" executed in ${(perfEnd - perfStart).toFixed(2)}ms`);
          debugLog('debug', `Context menu executed for command: ${interaction.commandName}`);
        } catch (error: any) {
          debugLog('error', `Context menu error for "${interaction.commandName}": ${error.message}`);
          await replySafe(interaction, 'An error occurred while processing this action.');
        }
      } else if (interaction.isCommand()) {
        debugLog('info', `Command interaction triggered - Command: ${interaction.commandName}`);
        debugLog('debug', `Command options: ${JSON.stringify((interaction as any).options?.data || {})}`);
        const perfStart = performance.now();
        await handleCommandInteraction(interaction, client);
        const perfEnd = performance.now();
        logger.info(`⏱️ [Performance] Slash Command "/${interaction.commandName}" executed in ${(perfEnd - perfStart).toFixed(2)}ms`);
      } else if (interaction.isAutocomplete()) {
        // ✅ Added Autocomplete Handling
        debugLog('info', `Autocomplete interaction triggered - Command: ${interaction.commandName}`);
        const command = client.slashCommands.get(interaction.commandName);
        if (!command || !command.autocomplete) return;
        try {
          await command.autocomplete(interaction);
          debugLog('debug', `Autocomplete executed for command: ${interaction.commandName}`);
        } catch (error: any) {
          debugLog('error', `Autocomplete error for "${interaction.commandName}": ${error.message}`);
        }
      } else {
        debugLog('warn', `Unhandled interaction type received: ${interaction.type}`);
      }
    } catch (error: any) {
      if (error.code === 10062) {
        debugLog('warn', `Interaction took too long to respond (10062): ${interaction.id}`);
        return;
      }
      debugLog('error', `Error in interactionCreate handler: ${error.message}\nStack: ${error.stack}`);
      if (!interaction.isAutocomplete()) {
        const int = interaction as import('discord.js').RepliableInteraction;
        if (!int.replied && !int.deferred) {
          await int.reply({
            content: 'An unexpected error occurred. Please try again later.',
            flags: MessageFlags.Ephemeral
          }).catch((err: any) => debugLog('error', `Failed to send error reply: ${err.message}`));
        }
      }
    }
  }
};
async function handleButtonInteraction(interaction: any, client: ExtendedClient) {
  const {
    customId,
    user
  } = interaction;
  debugLog('debug', `Processing button interaction - CustomID: ${customId}`);
  debugLog('debug', `Button pressed by user: ${user.tag} (${user.id})`);
  const cooldownKey = `${customId}-${user.id}`;
  if (isOnCooldown(cooldownKey)) {
    debugLog('info', `Cooldown active for user ${user.tag} on button ${customId}`);
    return replySafe(interaction, 'You are clicking too quickly! Please wait a moment.');
  }
  setCooldown(cooldownKey);
  debugLog('debug', `Cooldown set for key: ${cooldownKey}`);
  try {
    if (!interaction.deferred && !interaction.replied) {
      debugLog('debug', `Deferring button interaction for ${customId}`);
      //await interaction.deferUpdate();
    }

    // handle all quote buttons (remove, gif, color, bold, italic)
    if (customId.startsWith('quote_')) {
      const {
        handleQuoteButton
      } = require('../handlers/quote/QuoteContext');
      await handleQuoteButton(interaction);
      return;
    }

    // Only for non-quote buttons, check if the handler exists
    if (!handlers.has(customId)) {
      debugLog('warn', `No handler found for button: ${customId}`);
      return;
    }
    debugLog('debug', `Executing button handler for ${customId}`);
    await handleButton(interaction);
    debugLog('info', `Button interaction completed successfully - CustomID: ${customId}`);
  } catch (error: any) {
    debugLog('error', `Button handler error for "${customId}": ${error.message}\nStack: ${error.stack}`);
    await replySafe(interaction, 'An error occurred while processing your request.');
  }
}
async function handleCommandInteraction(interaction: any, client: ExtendedClient) {
  const {
    commandName
  } = interaction;
  debugLog('debug', `Processing command interaction - Command: ${commandName}`);
  debugLog('debug', `Command executed by user: ${interaction.user.tag} (${interaction.user.id})`);

  // List of command names to ignore
  const ignoredCommands = ['generate', 'placeholder1', 'placeholder2'];

  // Ignore the interaction if the command is in the ignored list
  if (ignoredCommands.includes(commandName)) {
    debugLog('info', `Command "${commandName}" is ignored by this bot instance.`);
    return; // Do nothing and exit
  }
  try {
    const command = client.slashCommands.get(commandName) as any;
    if (!command) {
      debugLog('warn', `Command not found: ${commandName}`);
      return replySafe(interaction, `Command "${commandName}" not found.`);
    }
    debugLog('debug', `Executing command handler for ${commandName}`);
    await command.execute(interaction, client);
    debugLog('info', `Command executed successfully: ${commandName}`);
  } catch (error: any) {
    debugLog('error', `Command handler error for "${commandName}": ${error.message}\nStack: ${error.stack}`);
    await replySafe(interaction, 'An error occurred while executing the command.');
  }
}
async function replySafe(interaction: any, content: any) {
  debugLog('debug', `Attempting safe reply - Content: ${content.slice(0, 50)}...`);
  try {
    if (!interaction.deferred && !interaction.replied) {
      debugLog('debug', 'Sending new ephemeral reply');
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral
      });
    } else if (interaction.deferred) {
      debugLog('debug', 'Sending followup message');
      await interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral
      });
    } else {
      debugLog('debug', 'Editing existing reply');
      await interaction.editReply({
        content
      });
    }
  } catch (error: any) {
    // surface discord 10008 (deleted deferred/reply message) and 10062 (expired interaction) loudly with context
    if (error?.code === 10008 || error?.code === 10062) {
      logger.warn(`[WARN] Reply skipped for interaction ${interaction.id} (Discord code ${error.code}): ${error.message}`);
      return;
    }
    debugLog('error', `Reply failed: ${error.message}`);
  }
}
function isOnCooldown(cooldownKey: any) {
  const status = cooldowns.has(cooldownKey);
  debugLog('debug', `Cooldown check - Key: ${cooldownKey}, Status: ${status}`);
  return status;
}
function setCooldown(cooldownKey: any) {
  debugLog('debug', `Setting cooldown - Key: ${cooldownKey}, Duration: ${COOLDOWN_DURATION}ms`);
  cooldowns.set(cooldownKey, Date.now());
  setTimeout(() => {
    cooldowns.delete(cooldownKey);
    debugLog('debug', `Cooldown expired - Key: ${cooldownKey}`);
  }, COOLDOWN_DURATION);
}