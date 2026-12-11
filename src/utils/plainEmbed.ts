import { APIEmbedField, EmbedBuilder } from 'discord.js';

// options accepted by createPlainEmbed for constructing monochrome discord embeds without color bars
export interface PlainEmbedOptions {
  title?: string;
  description?: string;
  fields?: APIEmbedField[];
  footer?: { text: string; iconURL?: string } | string;
  timestamp?: Date | number | boolean;
}

// matches decorative unicode emojis (pictographs, symbols, flags, keycaps) while allowing plain ascii punctuation
const EMOJI_PATTERN = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u;

// checks whether a string contains decorative unicode emojis so tests and embed builders can enforce r6
export function containsDecorativeEmoji(value: string): boolean {
  return EMOJI_PATTERN.test(value);
}

// creates an EmbedBuilder without calling setColor so discord renders no colored sidebar
export function createPlainEmbed(options: PlainEmbedOptions = {}): EmbedBuilder {
  const embed = new EmbedBuilder();

  if (typeof options.title === 'string' && options.title.trim().length > 0) {
    embed.setTitle(options.title);
  }

  if (typeof options.description === 'string' && options.description.trim().length > 0) {
    embed.setDescription(options.description);
  }

  if (Array.isArray(options.fields) && options.fields.length > 0) {
    const validFields = options.fields.filter(
      (field) => field.name.trim().length > 0 && field.value.trim().length > 0,
    );
    if (validFields.length > 0) {
      embed.addFields(validFields);
    }
  }

  if (typeof options.footer === 'string' && options.footer.trim().length > 0) {
    embed.setFooter({ text: options.footer });
  } else if (
    typeof options.footer === 'object' &&
    options.footer.text.trim().length > 0
  ) {
    embed.setFooter(options.footer);
  }

  if (options.timestamp === true) {
    embed.setTimestamp();
  } else if (options.timestamp instanceof Date || typeof options.timestamp === 'number') {
    embed.setTimestamp(options.timestamp);
  }

  return embed;
}

// validates that an EmbedBuilder or raw embed payload leaves color unset and avoids decorative emojis in headings
export function assertPlainEmbed(embed: EmbedBuilder | Record<string, unknown>): boolean {
  const raw: Record<string, unknown> =
    embed instanceof EmbedBuilder ? (embed.data as Record<string, unknown>) : embed;

  if (raw.color !== undefined && raw.color !== null) {
    return false;
  }

  if (typeof raw.title === 'string' && containsDecorativeEmoji(raw.title)) {
    return false;
  }

  if (typeof raw.description === 'string' && containsDecorativeEmoji(raw.description)) {
    return false;
  }

  if (Array.isArray(raw.fields)) {
    for (const entry of raw.fields) {
      if (typeof entry === 'object' && entry !== null) {
        const fieldName = (entry as Record<string, unknown>).name;
        if (typeof fieldName === 'string' && containsDecorativeEmoji(fieldName)) {
          return false;
        }
      }
    }
  }

  return true;
}
