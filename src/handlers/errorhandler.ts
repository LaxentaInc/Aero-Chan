import { DiscordAPIError, MessageFlags, RepliableInteraction } from 'discord.js';
import { red, yellow } from 'colorette';
import { logger } from '../utils/logger';

interface HandledErrorMarker {
  _handled?: boolean;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStack(error: unknown): string {
  return error instanceof Error && error.stack !== undefined ? error.stack : 'no stack available';
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function sendFallbackReply(
  interaction: RepliableInteraction | undefined,
  content: string,
): Promise<void> {
  if (interaction === undefined || interaction.replied || interaction.deferred) {
    return;
  }
  try {
    await interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
    });
  } catch (replyError: unknown) {
    logger.error(red(`[ErrorHandler] failed sending fallback reply: ${formatErrorMessage(replyError)}`));
  }
}

process.on('unhandledRejection', (reason: unknown) => {
  logger.error(
    red(
      `[ErrorHandler] unhandled rejection: ${formatErrorMessage(reason)}\nStack:\n${getErrorStack(reason)}`,
    ),
  );
});

process.on('uncaughtException', (error: Error) => {
  logger.error(
    red(`[ErrorHandler] uncaught exception: ${error.message}\nStack:\n${getErrorStack(error)}`),
  );
});

// centralized runtime error logger and safe interaction fallback responder
export default {
  async handle(
    error: unknown,
    source: string,
    interaction?: RepliableInteraction,
  ): Promise<void> {
    if (typeof error === 'object' && error !== null) {
      const marker = error as HandledErrorMarker;
      if (marker._handled === true) {
        return;
      }
      marker._handled = true;
    }

    const message = formatErrorMessage(error);
    const stack = getErrorStack(error);

    logger.error(red(`[ErrorHandler] error in ${source}: ${message}\nStack trace:\n${stack}`));

    if (error instanceof DiscordAPIError) {
      logger.error(red(`Discord API Error: ${error.message} (Code: ${String(error.code)})`));
      switch (error.code) {
        case 50013:
          logger.error(red('Missing Permissions.'));
          break;
        case 50007:
          logger.warn(yellow('Cannot message user (DMs likely disabled).'));
          break;
        case 10062:
          logger.warn(yellow('Unknown interaction: Possibly expired.'));
          break;
        case 50035:
          logger.error(red('Invalid Form Body: Check interaction payload or message structure.'));
          break;
        default:
          logger.error(red(`Unhandled API error code: ${String(error.code)}`));
      }
      await sendFallbackReply(interaction, 'A Discord API error occurred. Please try again later!');
      return;
    }

    const lowerMessage = message.toLowerCase();
    if (lowerMessage.includes('rate limit')) {
      logger.warn(yellow('Hit rate limit. Consider implementing retry logic.'));
      await sendFallbackReply(interaction, 'Rate limit hit. Please try again later!');
      return;
    }

    if (lowerMessage.includes('timeout')) {
      logger.warn(yellow('Timeout error detected.'));
      await sendFallbackReply(interaction, 'Request timed out. Please try again later!');
      return;
    }

    if (lowerMessage.includes('connection')) {
      logger.error(red('Connection error detected.'));
      await sendFallbackReply(interaction, 'Connection error occurred. Please try again later!');
      return;
    }

    if (message === 'This button has expired. Please try again.') {
      await sendFallbackReply(interaction, 'This button has expired. Please try again.');
      return;
    }

    await sendFallbackReply(interaction, 'An unexpected error occurred. Please try again later!');
    logger.error(
      red(`[ErrorHandler] unhandled error: ${getErrorName(error)} - ${message}\nStack trace:\n${stack}`),
    );
  },

  handleUnknownInteraction(interaction: { type: unknown }): void {
    logger.warn(yellow(`[ErrorHandler] unknown interaction detected: ${String(interaction.type)}`));
  },

  handleUnknownMessage(message: { content: string }): void {
    logger.warn(yellow(`[ErrorHandler] unknown message received: ${message.content}`));
  },
};
