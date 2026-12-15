import {
  ActionRowBuilder,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import {
  registerButtonPrefix,
  savePersistentButton,
} from '../../../handlers/buttonHandler';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { getRedisClient } from '../../../utils/redisClient';
import {
  getWallpaperIndex,
  POPULAR_WALLPAPER_QUERIES,
  searchWallpapers,
  suggestWallpaperTags,
  type WallpaperEntry,
} from '../../../utils/wallpaperIndex';

const WALLPAPER_BTN_PREFIX = 'wallpaper:';
const SESSION_TTL_SECONDS = 900;

interface WallpaperSession {
  query: string;
  index: number;
  userId: string;
  expiresAt: number;
}

const memorySessions = new Map<string, WallpaperSession>();
let routerRegistered = false;

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionKey(sessionId: string): string {
  return `aero:wallpaper:session:${sessionId}`;
}

async function saveSession(sessionId: string, session: WallpaperSession): Promise<void> {
  memorySessions.set(sessionId, session);
  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      await redis.set(sessionKey(sessionId), JSON.stringify(session), SESSION_TTL_SECONDS);
    } catch (error: unknown) {
      logger.warn(`[wallpaper] redis session write failed: ${formatErrorMessage(error)}`);
    }
  }
}

async function loadSession(sessionId: string): Promise<WallpaperSession | null> {
  const mem = memorySessions.get(sessionId);
  if (mem !== undefined && mem.expiresAt > Date.now()) {
    return mem;
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(sessionKey(sessionId));
      if (raw !== null) {
        const parsed = JSON.parse(raw) as WallpaperSession;
        if (parsed.expiresAt > Date.now()) {
          memorySessions.set(sessionId, parsed);
          return parsed;
        }
      }
    } catch (error: unknown) {
      logger.warn(`[wallpaper] redis session read failed: ${formatErrorMessage(error)}`);
    }
  }
  return null;
}

function buildQueryChoicesForEntry(entry: WallpaperEntry, currentQuery: string): string[] {
  const lowerCurrent = currentQuery.toLowerCase();
  const picks: string[] = [];

  for (const tag of entry.tags) {
    const clean = tag.trim();
    if (
      clean.length >= 2 &&
      clean.length <= 24 &&
      clean.toLowerCase() !== lowerCurrent &&
      !picks.some((p) => p.toLowerCase() === clean.toLowerCase())
    ) {
      picks.push(clean);
      if (picks.length >= 3) break;
    }
  }

  for (const pop of POPULAR_WALLPAPER_QUERIES) {
    if (picks.length >= 5) break;
    if (
      pop.toLowerCase() !== lowerCurrent &&
      !picks.some((p) => p.toLowerCase() === pop.toLowerCase())
    ) {
      picks.push(pop);
    }
  }

  return picks.slice(0, 5);
}

async function buildWallpaperPayload(
  sessionId: string,
  session: WallpaperSession,
  guildId: string,
) {
  const idx = getWallpaperIndex();
  if (idx === null) {
    return {
      embeds: [
        createPlainEmbed({
          title: 'Wallpaper Index Unavailable',
          description: 'The ColorWall wallpaper index could not be loaded on this host.',
        }),
      ],
      components: [],
    };
  }

  const matches = searchWallpapers(session.query, idx);
  if (matches.length === 0) {
    return {
      embeds: [
        createPlainEmbed({
          title: 'No Wallpapers Found',
          description: `No wallpapers matched "${session.query}". Try another query or pick one below.`,
        }),
      ],
      components: [],
    };
  }

  const safeIndex = ((session.index % matches.length) + matches.length) % matches.length;
  session.index = safeIndex;
  const entry = matches[safeIndex];
  if (entry === undefined) {
    return {
      embeds: [
        createPlainEmbed({
          title: 'No Wallpapers Found',
          description: 'No wallpaper entry was available at this position.',
        }),
      ],
      components: [],
    };
  }

  await saveSession(sessionId, session);

  const tagsPreview =
    entry.tags.length > 0 ? entry.tags.slice(0, 8).map((t) => `\`${t}\``).join(' ') : 'None';
  const queryLabel = session.query.length > 0 ? session.query : 'All (Archive)';

  const embed = createPlainEmbed({
    title: entry.title.slice(0, 200),
    description: `**Tags:** ${tagsPreview}\n[Direct Image](${entry.url})`,
    footer: `Result ${String(safeIndex + 1)} / ${matches.length.toLocaleString()} | Query: ${queryLabel}`,
    timestamp: true,
  }).setImage(entry.url);

  const now = Date.now();
  const expiresAt = now + SESSION_TTL_SECONDS * 1000;

  const prevId = `${WALLPAPER_BTN_PREFIX}prev:${sessionId}`;
  const nextId = `${WALLPAPER_BTN_PREFIX}next:${sessionId}`;
  const randId = `${WALLPAPER_BTN_PREFIX}rand:${sessionId}`;

  await Promise.all([
    savePersistentButton({
      customId: prevId,
      type: 'wallpaper_nav',
      guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId, action: 'prev' },
    }),
    savePersistentButton({
      customId: nextId,
      type: 'wallpaper_nav',
      guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId, action: 'next' },
    }),
    savePersistentButton({
      customId: randId,
      type: 'wallpaper_nav',
      guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId, action: 'rand' },
    }),
  ]);

  const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(prevId)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(matches.length <= 1),
    new ButtonBuilder()
      .setCustomId(nextId)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(matches.length <= 1),
    new ButtonBuilder()
      .setCustomId(randId)
      .setLabel('Random')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(matches.length <= 1),
    new ButtonBuilder()
      .setLabel('Full Image')
      .setStyle(ButtonStyle.Link)
      .setURL(entry.url),
    new ButtonBuilder()
      .setLabel('ColorWall')
      .setStyle(ButtonStyle.Link)
      .setURL('https://colorwall.xyz'),
  );

  // row 2: navigable tag/query switchers for exploring related categories with one click
  const queryChoices = buildQueryChoicesForEntry(entry, session.query);
  const queryRow = new ActionRowBuilder<ButtonBuilder>();

  await Promise.all(
    queryChoices.map(async (qTag, i) => {
      const qId = `${WALLPAPER_BTN_PREFIX}q:${String(i)}:${sessionId}`;
      await savePersistentButton({
        customId: qId,
        type: 'wallpaper_query',
        guildId,
        userId: session.userId,
        authorizedIds: [session.userId],
        createdAt: now,
        expiresAt,
        data: { sessionId, query: qTag },
      });
      queryRow.addComponents(
        new ButtonBuilder()
          .setCustomId(qId)
          .setLabel(qTag.slice(0, 40))
          .setStyle(ButtonStyle.Secondary),
      );
    }),
  );

  const components =
    queryChoices.length > 0 ? [navRow, queryRow] : [navRow];

  return {
    embeds: [embed],
    components,
  };
}

function ensureWallpaperButtonRouter(): void {
  if (routerRegistered) return;
  routerRegistered = true;

  registerButtonPrefix(WALLPAPER_BTN_PREFIX, async (interaction: ButtonInteraction, meta) => {
    const rest = interaction.customId.slice(WALLPAPER_BTN_PREFIX.length);
    const parts = rest.split(':');
    const action = parts[0];
    const sid = action === 'q' ? (parts[2] ?? '') : (parts[1] ?? '');

    const session = await loadSession(sid);
    if (session === null || session.expiresAt < Date.now()) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Session Expired',
            description: 'This wallpaper browser session has expired. Run `/wallpaper` again.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (session.userId !== interaction.user.id) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Not Your Session',
            description: 'Run `/wallpaper` yourself to browse wallpapers.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const idx = getWallpaperIndex();
    if (idx === null) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Index Unavailable',
            description: 'Wallpaper index is not available right now.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === 'q') {
      const nextQuery = typeof meta?.data?.query === 'string' ? meta.data.query : '';
      session.query = nextQuery;
      session.index = 0;
    } else {
      const matches = searchWallpapers(session.query, idx);
      const total = Math.max(1, matches.length);
      if (action === 'prev') {
        session.index = (session.index - 1 + total) % total;
      } else if (action === 'next') {
        session.index = (session.index + 1) % total;
      } else if (action === 'rand') {
        session.index = Math.floor(Math.random() * total);
      }
    }

    session.expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
    const payload = await buildWallpaperPayload(sid, session, interaction.guildId ?? 'dm');
    await interaction.update(payload);
  });
}

ensureWallpaperButtonRouter();

export default {
  data: new SlashCommandBuilder()
    .setName('wallpaper')
    .setDescription('Browse and search 300k+ wallpapers from ColorWall')
    .setIntegrationTypes(0, 1)
    .setContexts(0, 1, 2)
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('Search by tag or title (leave empty for a random wallpaper)')
        .setRequired(false)
        .setAutocomplete(true)
        .setMaxLength(100),
    ),
  category: 'utility',
  async autocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const idx = getWallpaperIndex();
    if (idx === null) {
      await interaction.respond([]);
      return;
    }
    const focused = interaction.options.getFocused();
    const suggestions = suggestWallpaperTags(focused, idx);
    await interaction.respond(
      suggestions.map((tag) => ({
        name: tag.slice(0, 100),
        value: tag.slice(0, 100),
      })),
    );
  },
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply();
    }

    const idx = getWallpaperIndex();
    if (idx === null) {
      await interaction.editReply({
        embeds: [
          createPlainEmbed({
            title: 'Wallpaper Index Unavailable',
            description: 'The ColorWall wallpaper index could not be loaded.',
          }),
        ],
      });
      return;
    }

    const rawQuery = (interaction.options.getString('query') ?? '').trim();
    const matches = searchWallpapers(rawQuery, idx);
    if (matches.length === 0) {
      const randomFallback = POPULAR_WALLPAPER_QUERIES.slice(0, 5)
        .map((q) => `\`${q}\``)
        .join(', ');
      await interaction.editReply({
        embeds: [
          createPlainEmbed({
            title: 'No Wallpapers Found',
            description: `No wallpapers matched "${rawQuery}". Try popular queries like ${randomFallback}.`,
          }),
        ],
      });
      return;
    }

    // if no query was provided, start on a random wallpaper from the archive
    const startIndex = rawQuery.length === 0 ? Math.floor(Math.random() * matches.length) : 0;
    const sessionId = `${interaction.user.id.slice(-6)}_${String(Date.now()).slice(-6)}`;
    const session: WallpaperSession = {
      query: rawQuery,
      index: startIndex,
      userId: interaction.user.id,
      expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000,
    };

    const payload = await buildWallpaperPayload(sessionId, session, interaction.guildId ?? 'dm');
    await interaction.editReply(payload);
  },
};
