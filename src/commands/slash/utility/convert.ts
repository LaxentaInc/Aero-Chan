import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ChatInputCommandInteraction,
  ComponentType,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import ffmpegPath from 'ffmpeg-static';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

const TEMP_DIR = path.join(__dirname, '../../../temp/conversions');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

const CONVERSIONS: Record<string, { formats: string[]; from: string[] }> = {
  video: {
    formats: ['mp4', 'webm', 'gif'],
    from: ['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'm4v', 'gif'],
  },
  audio: {
    formats: ['mp3', 'wav', 'ogg'],
    from: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'wma', 'webm'],
  },
  image: {
    formats: ['png', 'jpg', 'webp'],
    from: ['png', 'jpg', 'jpeg', 'webp', 'bmp'],
  },
};

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;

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

function getFileExtension(filename: string): string {
  const parts = filename.split('.');
  return parts.length > 1 ? parts[parts.length - 1].toLowerCase() : '';
}

function getAvailableFormats(inputExt: string): string[] {
  const formats = new Set<string>();
  for (const data of Object.values(CONVERSIONS)) {
    if (data.from.includes(inputExt)) {
      for (const fmt of data.formats) {
        formats.add(fmt);
      }
    }
  }
  return Array.from(formats).filter((f) => f !== inputExt);
}

function downloadFile(url: string, filepath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(filepath);
    const req = transport.get(url, (response) => {
      if (response.statusCode !== 200) {
        file.close();
        fs.unlink(filepath, () => undefined);
        reject(new Error(`HTTP ${String(response.statusCode ?? 'unknown')}`));
        return;
      }
      response.pipe(file);
      file.on('finish', () => {
        file.close();
        resolve();
      });
    });
    req.on('error', (err) => {
      file.close();
      fs.unlink(filepath, () => undefined);
      reject(err);
    });
  });
}

function convertFile(
  inputPath: string,
  outputPath: string,
  outputFormat: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const binaryPath = ffmpegPath;
    if (binaryPath === null) {
      reject(new Error('ffmpeg binary is not available on this platform'));
      return;
    }

    const args = ['-i', inputPath];
    if (outputFormat === 'gif') {
      args.push('-vf', 'fps=15,scale=480:-1:flags=lanczos', '-loop', '0');
    } else if (outputFormat === 'mp4') {
      args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k');
    } else if (outputFormat === 'webm') {
      args.push('-c:v', 'libvpx', '-crf', '10', '-b:v', '1M', '-c:a', 'libvorbis');
    } else if (outputFormat === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-b:a', '192k');
    } else if (outputFormat === 'wav') {
      args.push('-c:a', 'pcm_s16le');
    }
    args.push('-y', outputPath);

    const ffmpeg = spawn(binaryPath, args);
    let stderr = '';
    ffmpeg.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    ffmpeg.on('close', (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        resolve();
      } else {
        reject(new Error(`FFmpeg exited with code ${String(code)}: ${stderr.slice(-200)}`));
      }
    });
    ffmpeg.on('error', (err) => {
      reject(err);
    });
  });
}

// media format converter with plain embeds and accurate discord 25mb upload limit notice
export default {
  data: new SlashCommandBuilder()
    .setName('convert')
    .setDescription('Convert media files to different formats')
    .setContexts(0, 1, 2)
    .setIntegrationTypes(0, 1)
    .addAttachmentOption((option) =>
      option.setName('file').setDescription('The file to convert').setRequired(true),
    ),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const attachment = interaction.options.getAttachment('file', true);

    if (attachment.size > MAX_FILE_SIZE_BYTES) {
      const sizeLimitEmbed = createPlainEmbed({
        title: 'File Too Large',
        description:
          `This file is **${(attachment.size / 1024 / 1024).toFixed(2)} MB**, which exceeds Discord's **25 MB** attachment conversion limit.`,
        footer: 'Please upload a file smaller than 25 MB.',
        timestamp: true,
      });
      await interaction.reply({
        embeds: [sizeLimitEmbed],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const inputExt = getFileExtension(attachment.name);
    const availableFormats = getAvailableFormats(inputExt);
    if (availableFormats.length === 0) {
      await interaction.reply({
        content: `Unsupported format: cannot convert \`.${inputExt}\` files. Supported: mp4, webm, mov, avi, mkv, mp3, wav, ogg, png, jpg, gif.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const selectMenu = new StringSelectMenuBuilder()
      .setCustomId(`convert_${interaction.user.id}_${String(Date.now())}`)
      .setPlaceholder('Choose output format...')
      .addOptions(
        availableFormats.map((format) => ({
          label: `Convert to ${format.toUpperCase()}`,
          value: format,
          description: `Transcode file to .${format}`,
        })),
      );
    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

    const embed = createPlainEmbed({
      title: 'File Conversion',
      description: `Ready to convert **${attachment.name}**.\n\n**File Info:**\nSize: \`${(attachment.size / 1024 / 1024).toFixed(2)} MB\`\nType: \`.${inputExt.toUpperCase()}\``,
      fields: [
        {
          name: 'Available Formats',
          value: availableFormats.map((f) => `\`${f.toUpperCase()}\``).join(', '),
          inline: false,
        },
      ],
      timestamp: true,
    });

    if (attachment.contentType?.startsWith('image') === true) {
      embed.setThumbnail(attachment.url);
    }

    await interaction.reply({
      embeds: [embed],
      components: [row],
    });
    const response = await interaction.fetchReply();

    const conversionData = {
      attachmentUrl: attachment.url,
      originalName: attachment.name,
      inputExt,
    };

    const collector = response.createMessageComponentCollector({
      componentType: ComponentType.StringSelect,
      filter: (i) =>
        i.customId.startsWith('convert_') && i.user.id === interaction.user.id,
      time: 300_000,
      max: 1,
    });

    collector.on('collect', (i) => {
      void (async () => {
        const outputFormat = i.values[0];
        const timestamp = Date.now();
        const inputPath = path.join(TEMP_DIR, `input_${String(timestamp)}.${inputExt}`);
        const outputPath = path.join(TEMP_DIR, `output_${String(timestamp)}.${outputFormat}`);

        try {
          await i.deferUpdate();

          const processingEmbed = createPlainEmbed({
            title: 'Converting Media...',
            description: `**Processing:** \`${attachment.name}\`\n**Target:** \`.${outputFormat.toUpperCase()}\`\n\nThis may take a few seconds depending on file size.`,
          });

          await i.editReply({
            embeds: [processingEmbed],
            components: [],
          });

          await downloadFile(conversionData.attachmentUrl, inputPath);
          await convertFile(inputPath, outputPath, outputFormat);

          const stats = fs.statSync(outputPath);
          if (stats.size > MAX_FILE_SIZE_BYTES) {
            throw new Error(
              `Output too large: ${(stats.size / 1024 / 1024).toFixed(2)} MB (Discord limit: 25 MB)`,
            );
          }

          const outputFilename = `${conversionData.originalName.replace(/\.[^/.]+$/, '')}.${outputFormat}`;
          const fileAttachment = new AttachmentBuilder(outputPath, {
            name: outputFilename,
          });

          const successEmbed = createPlainEmbed({
            title: 'Conversion Complete',
            description: `Successfully converted to **${outputFormat.toUpperCase()}**.`,
            fields: [
              {
                name: 'Input',
                value: `\`${attachment.name}\`\n${(attachment.size / 1024 / 1024).toFixed(2)} MB`,
                inline: true,
              },
              {
                name: 'Output',
                value: `\`${outputFilename}\`\n${(stats.size / 1024 / 1024).toFixed(2)} MB`,
                inline: true,
              },
            ],
            timestamp: true,
          });

          await i.editReply({
            embeds: [successEmbed],
            files: [fileAttachment],
            components: [],
          });
        } catch (error: unknown) {
          logger.error(`[Slash:convert] conversion error: ${formatErrorMessage(error)}`);
          const errorEmbed = createPlainEmbed({
            title: 'Conversion Failed',
            description: `**Error:** ${formatErrorMessage(error)}\n\nThis format combination may not be supported or the file may be corrupted.`,
          });
          try {
            await i.editReply({
              embeds: [errorEmbed],
              components: [],
            });
          } catch (replyErr: unknown) {
            logger.error(
              `[Slash:convert] failed updating error state: ${formatErrorMessage(replyErr)}`,
            );
          }
        } finally {
          if (fs.existsSync(inputPath)) {
            fs.unlinkSync(inputPath);
          }
          if (fs.existsSync(outputPath)) {
            fs.unlinkSync(outputPath);
          }
        }
      })();
    });

    collector.on('end', (collected, reason) => {
      if (reason === 'time' && collected.size === 0) {
        const timeoutEmbed = createPlainEmbed({
          title: 'Conversion Timed Out',
          description: 'You did not select an output format in time.',
        });
        void interaction
          .editReply({
            embeds: [timeoutEmbed],
            components: [],
          })
          .catch((err: unknown) => {
            const code = getDiscordErrorCode(err);
            if (code !== 10008 && code !== 10062) {
              logger.error(
                `[Slash:convert] timeout editReply failed: ${formatErrorMessage(err)}`,
              );
            }
          });
      }
    });
  },
};
