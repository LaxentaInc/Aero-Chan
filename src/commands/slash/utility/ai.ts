import {
  ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { handleAgentInteraction } from '../../../handlers/aiAgent';
import type { ExtendedClient } from '../../../types/client';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// slash command entry point routing natural-language requests through the shared openrouter agent pipeline
export default {
  data: new SlashCommandBuilder()
    .setName('aero')
    .setDescription('Interpret and run bot commands from natural language')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName('request')
        .setDescription('Describe what command or setting you want to run')
        .setRequired(true)
        .setMaxLength(500),
    ),
  category: 'utility',
  async execute(interaction: ChatInputCommandInteraction, client?: ExtendedClient): Promise<void> {
    try {
      const resolvedClient = client ?? (interaction.client as ExtendedClient);
      await handleAgentInteraction(interaction, resolvedClient);
    } catch (error: unknown) {
      logger.error(`[/ai] command failed: ${formatErrorMessage(error)}`);
      const errorEmbed = createPlainEmbed({
        title: 'AI Command Interpreter Error',
        description: 'Unable to process your request right now. Please try again.',
      });
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ embeds: [errorEmbed] });
      } else {
        await interaction.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral });
      }
    }
  },
};
