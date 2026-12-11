import { Message } from 'discord.js';
import { handleAgentPrefixCommand } from '../../../handlers/aiAgent';
import type { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// prefix command entry point routing !aero / !ask / !agent / !ai <request> through the shared openrouter agent pipeline
export default {
  name: 'aero',
  aliases: ['ai', 'ask', 'agent'],
  description: 'Interpret and run bot commands from natural language',
  usage: '!aero <request>',
  cooldown: 3,
  category: 'general',
  async execute(message: Message, args: string[], client?: ExtendedClient): Promise<void> {
    if (!message.inGuild()) {
      return;
    }

    const resolvedClient = client ?? (message.client as ExtendedClient);
    const requestText = args.join(' ').trim();
    if (requestText.length === 0) {
      await message.reply({
        embeds: [
          createPlainEmbed({
            title: 'Aero Command Interpreter',
            description:
              'Provide a natural-language request after `!aero` (or start a message with `Aero`). Example: `Aero open automod panel` or `!aero check server info`.',
          }),
        ],
      });
      return;
    }

    try {
      await handleAgentPrefixCommand(message, requestText, resolvedClient);
    } catch (error: unknown) {
      logger.error(`[prefix !ai] command failed: ${formatErrorMessage(error)}`);
      await message.reply({
        embeds: [
          createPlainEmbed({
            title: 'AI Command Interpreter Error',
            description: 'Unable to process your request right now. Please try again.',
          }),
        ],
      });
    }
  },
};
