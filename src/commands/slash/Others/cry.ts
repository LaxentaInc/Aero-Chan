import { SlashCommandBuilder, EmbedBuilder } from "discord.js";
import axios from "axios";
import { logger } from "../../../utils/logger";

export default {
  data: new SlashCommandBuilder().setName('cry').setDescription('*cries*').setIntegrationTypes(0, 1).setContexts(0, 1, 2).addUserOption((option: any) => option.setName('target').setDescription('The user making you cry').setRequired(false)),
  async execute(interaction: any) {
    const target = interaction.options.getUser('target');
    await interaction.deferReply();
    try {
      // pass explicit user-agent and accept headers so nekos.best/cloudflare does not reject the default axios client with 403
      const response = await (axios.get('https://nekos.best/api/v2/cry', {
        timeout: 5000,
        headers: {
          'User-Agent': 'AeroBot/1.0 (Discord Bot)',
          'Accept': 'application/json'
        }
      }) as any);
      const gif = response.data?.results?.[0]?.url;
      if (!gif) {
        await interaction.editReply({
          content: 'too sad to cry...'
        });
        return;
      }
      let desc;
      if (target && target.id !== interaction.user.id) {
        desc = `-# **${interaction.user.username}** cries because of **${target.username}!**`;
      } else {
        desc = `-# **${interaction.user.username}** is crying...`;
      }
      const embed = new EmbedBuilder().setDescription(desc).setImage(gif);
      await interaction.editReply({
        embeds: [embed]
      });
    } catch (e: any) {
      const status = e?.response?.status;
      logger.error(`[cry] command failed (${status ? `HTTP ${status}` : e?.code || 'unknown'}): ${e?.message || e}`);

      // if the deferred reply message was already deleted (10008) or expired (10062), do not attempt editReply again
      if (e?.code === 10008 || e?.code === 10062) {
        return;
      }

      // guard the fallback editReply so a missing deferred message logs loudly instead of crashing handleCommandInteraction
      try {
        await interaction.editReply({
          content: 'failed to cry!'
        });
      } catch (replyErr: any) {
        logger.error(`[cry] failed to send error editReply (code ${replyErr?.code || 'unknown'}): ${replyErr?.message || replyErr}`);
      }
    }
  }
};