import crypto from 'crypto';
import axios from 'axios';
import * as cheerio from 'cheerio';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  InteractionContextType,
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
import { renderWebPreviewPng } from '../../../utils/webPreviewCanvas';

const SEARCH_CACHE_TTL_SECONDS = 900;
const SEARCH_SESSION_TTL_SECONDS = 600;
const SEARCH_TIMEOUT_MS = 6000;
const MAX_RESULTS = 9;
const RESULTS_PER_PAGE = 3;
const MAX_PREVIEW_BUTTONS = 4;
const SEARCH_PAGE_PREFIX = 'googlesearch_page:';
const SEARCH_PREVIEW_PREFIX = 'search_preview:';
const NOKIA_WML_UA =
  'Nokia7610/2.0 (5.0509.0) SymbianOS/7.0s Series60/2.1 Profile/MIDP-2.0 Configuration/CLDC-1.0';

let searchPreviewRouterRegistered = false;
const activePreviewUsers = new Set<string>();

interface SearchPageSession {
  query: string;
  userId: string;
  response: SearchResponse;
  expiresAt: number;
}

const searchSessions = new Map<string, SearchPageSession>();
let pageRouterRegistered = false;

export interface SearchResultItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
}

export interface SearchOverview {
  text: string;
  source: string;
  url: string;
  thumbnailUrl?: string;
}

export interface SearchResponse {
  engine: string;
  cached: boolean;
  overview: SearchOverview | null;
  results: SearchResultItem[];
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildSearchCacheKey(query: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(query.trim().toLowerCase())
    .digest('hex')
    .slice(0, 24);
  return `aero:search:v3:${hash}`;
}

// strips conversational filler ("what the fuck is that", "tell me about") so search engines get clean keywords
export function normalizeSearchQuery(rawQuery: string): string {
  const cleaned = rawQuery
    .replace(
      /\b(?:what\s+the\s+(?:fuck|hell|heck)\s+is\s+(?:that|this)|what\s+is\s+(?:that|this)|wtf\s+is\s+(?:that|this)|tell\s+me\s+about|explain\s+to\s+me|can\s+you\s+search|please\s+search)\b/gi,
      ' ',
    )
    .replace(/[?!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length >= 2 ? cleaned : rawQuery.trim();
}

// registers persistent prefix router for search result preview buttons
function ensureSearchPreviewButtonRouter(): void {
  if (searchPreviewRouterRegistered) {
    return;
  }
  searchPreviewRouterRegistered = true;

  registerButtonPrefix(SEARCH_PREVIEW_PREFIX, async (interaction: ButtonInteraction, meta) => {
    if (meta && meta.expiresAt > 0 && meta.expiresAt < Date.now()) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Preview Expired',
            description: 'This search preview button has expired. Run `/searchgoogle` again.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const targetUrl = typeof meta?.data?.url === 'string' ? meta.data.url : '';
    const targetTitle = typeof meta?.data?.title === 'string' ? meta.data.title : 'Page Preview';
    const targetSnippet = typeof meta?.data?.snippet === 'string' ? meta.data.snippet : '';
    if (targetUrl.length === 0) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Preview Unavailable',
            description: 'Could not resolve the target URL for this preview button.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (activePreviewUsers.has(interaction.user.id)) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Preview In Progress',
            description: 'Please wait for your current page preview to finish rendering.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    activePreviewUsers.add(interaction.user.id);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { buffer, snapshot } = await renderWebPreviewPng(targetUrl, {
        title: targetTitle,
        snippet: targetSnippet,
      });
      const attachment = new AttachmentBuilder(buffer, { name: 'preview.png' });
      const previewEmbed = createPlainEmbed({
        title: truncateText(snapshot.title || targetTitle, 100),
        description: `[Open Original Page](${snapshot.url})`,
        footer: `Preview rendered from ${snapshot.domain}`,
        timestamp: true,
      }).setImage('attachment://preview.png');

      await interaction.editReply({
        embeds: [previewEmbed],
        files: [attachment],
      });
    } catch (error: unknown) {
      logger.warn(`[searchgoogle preview] failed for ${targetUrl}: ${formatErrorMessage(error)}`);
      const errEmbed = createPlainEmbed({
        title: 'Preview Failed',
        description: `Could not render preview for [this page](${targetUrl}): ${formatErrorMessage(error)}`,
      });
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ embeds: [errEmbed] });
      } else {
        await interaction.reply({ embeds: [errEmbed], flags: MessageFlags.Ephemeral });
      }
    } finally {
      activePreviewUsers.delete(interaction.user.id);
    }
  });
}

ensureSearchPreviewButtonRouter();

function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  if (!rawHref) return '';
  try {
    const normalized = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref;
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const target = parsed.searchParams.get('uddg');
    if (target !== null && target.startsWith('http')) {
      return target;
    }
    return normalized.startsWith('http') ? normalized : '';
  } catch {
    return rawHref.startsWith('http') ? rawHref : '';
  }
}

function unwrapBingUrl(rawHref: string): string {
  if (!rawHref) return '';
  try {
    const parsed = new URL(rawHref);
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u');
      if (encoded !== null && encoded.startsWith('a1') && encoded.length > 2) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        if (decoded.startsWith('http://') || decoded.startsWith('https://')) {
          return decoded;
        }
      }
    }
    return rawHref.startsWith('http') ? rawHref : '';
  } catch {
    return rawHref.startsWith('http') ? rawHref : '';
  }
}

function unwrapGoogleUrl(rawHref: string): string {
  if (!rawHref) return '';
  try {
    const parsed = new URL(rawHref, 'https://www.google.com');
    if (parsed.pathname === '/url') {
      const target = parsed.searchParams.get('q') ?? parsed.searchParams.get('url');
      if (target !== null && target.startsWith('http')) {
        return target;
      }
    }
    return parsed.href.startsWith('http') && !parsed.hostname.endsWith('google.com')
      ? parsed.href
      : '';
  } catch {
    return rawHref.startsWith('http') ? rawHref : '';
  }
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

// tier 1: google wml endpoint with nokia user-agent and consent cookie (falls back cleanly on 403/302)
async function fetchGoogleWml(query: string): Promise<SearchResultItem[] | null> {
  try {
    const url = `https://www.google.com/wml/search?q=${encodeURIComponent(query)}`;
    const resp = await axios.get<string>(url, {
      timeout: 3000,
      headers: {
        'User-Agent': NOKIA_WML_UA,
        Cookie: 'CONSENT=YES+',
        Accept: 'text/html,application/xhtml+xml',
      },
      responseType: 'text',
      validateStatus: () => true,
    });

    if (resp.status === 403 || resp.status === 302 || resp.status >= 400) {
      return null;
    }

    const html = typeof resp.data === 'string' ? resp.data : '';
    if (html.includes('403. That’s an error.') || html.includes('302 Moved') || html.includes('unusual traffic')) {
      return null;
    }

    const $ = cheerio.load(html);
    const results: SearchResultItem[] = [];

    $('a').each((_, el) => {
      if (results.length >= MAX_RESULTS) return false;
      const href = unwrapGoogleUrl($(el).attr('href') ?? '');
      const title = truncateText($(el).text(), 90);
      if (title.length > 2 && href.length > 0) {
        const parentText = truncateText($(el).parent().text().replace(title, ''), 180);
        results.push({
          title,
          url: href,
          domain: extractDomain(href),
          snippet: parentText.length > 10 ? parentText : 'Google WML search result.',
        });
      }
      return undefined;
    });

    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

// tier 2: bing organic search html parsed via cheerio
async function fetchBingHtml(query: string): Promise<SearchResultItem[] | null> {
  try {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
    const resp = await axios.get<string>(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'text/html,application/xhtml+xml',
      },
      responseType: 'text',
    });

    const html = typeof resp.data === 'string' ? resp.data : '';
    const $ = cheerio.load(html);
    const results: SearchResultItem[] = [];

    $('.b_algo').each((_, el) => {
      if (results.length >= MAX_RESULTS) return false;
      const anchor = $(el).find('h2 a').first();
      const title = truncateText(anchor.text(), 90);
      const href = unwrapBingUrl(anchor.attr('href') ?? '');
      const snippet = truncateText($(el).find('.b_caption p, p').first().text(), 180);

      if (title.length > 0 && href.startsWith('http')) {
        results.push({
          title,
          url: href,
          domain: extractDomain(href),
          snippet: snippet.length > 0 ? snippet : 'No description available.',
        });
      }
      return undefined;
    });

    if (results.length > 0) {
      return results;
    }

    if (html.includes('g-recaptcha') || html.includes('cf-turnstile')) {
      logger.warn('[googlesearch] bing returned anti-bot challenge; falling back');
    }
    return null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] bing html failed: ${formatErrorMessage(error)}`);
    return null;
  }
}

// tier 3: duckduckgo html endpoint parsed via cheerio
async function fetchDuckDuckGoHtml(query: string): Promise<SearchResultItem[] | null> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const resp = await axios.get<string>(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'text/html,application/xhtml+xml',
      },
      responseType: 'text',
    });

    const html = typeof resp.data === 'string' ? resp.data : '';
    if (
      html.includes('bots use DuckDuckGo too') ||
      html.includes('g-recaptcha') ||
      html.includes('cf-turnstile')
    ) {
      return null;
    }

    const $ = cheerio.load(html);
    const results: SearchResultItem[] = [];

    $('.result').each((_, el) => {
      if (results.length >= MAX_RESULTS) return false;
      const anchor = $(el).find('.result__a').first();
      const title = truncateText(anchor.text(), 90);
      const urlValue = unwrapDuckDuckGoUrl(anchor.attr('href') ?? '');
      const snippet = truncateText($(el).find('.result__snippet').text(), 180);

      if (title.length > 0 && urlValue.length > 0) {
        results.push({
          title,
          url: urlValue,
          domain: extractDomain(urlValue),
          snippet: snippet.length > 0 ? snippet : 'No description available.',
        });
      }
      return undefined;
    });

    return results.length > 0 ? results : null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] duckduckgo html failed: ${formatErrorMessage(error)}`);
    return null;
  }
}

// fetches quick summary + thumbnail image from duckduckgo instant answer api in parallel
async function fetchInstantOverview(query: string): Promise<SearchOverview | null> {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const resp = await axios.get<{
      Heading?: string;
      AbstractText?: string;
      AbstractSource?: string;
      AbstractURL?: string;
      Image?: string;
    }>(url, {
      timeout: 2500,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'application/json',
      },
    });

    const data = resp.data;
    const rawImg = typeof data?.Image === 'string' ? data.Image.trim() : '';
    const thumbnailUrl =
      rawImg.length > 0
        ? rawImg.startsWith('http')
          ? rawImg
          : `https://duckduckgo.com${rawImg.startsWith('/') ? '' : '/'}${rawImg}`
        : undefined;

    const abstractText = typeof data?.AbstractText === 'string' ? data.AbstractText.trim() : '';
    const abstractUrl = typeof data?.AbstractURL === 'string' ? data.AbstractURL.trim() : '';

    if (abstractText.length === 0 && thumbnailUrl === undefined) {
      return null;
    }

    return {
      text: abstractText.length > 0 ? truncateText(abstractText, 280) : '',
      source: typeof data?.AbstractSource === 'string' && data.AbstractSource.length > 0
        ? data.AbstractSource
        : 'Overview',
      url: abstractUrl.startsWith('http') ? abstractUrl : '',
      thumbnailUrl,
    };
  } catch {
    return null;
  }
}

// tier 4: official wikipedia mediawiki search api (captcha-free fallback)
async function fetchWikipediaSearch(query: string): Promise<SearchResultItem[] | null> {
  try {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&utf8=1&srlimit=${String(MAX_RESULTS)}`;
    const resp = await axios.get<{
      query?: {
        search?: { title?: string; snippet?: string }[];
      };
    }>(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'application/json',
      },
    });

    const items = resp.data?.query?.search ?? [];
    const results: SearchResultItem[] = [];

    for (const item of items) {
      if (results.length >= MAX_RESULTS) break;
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (title.length === 0) continue;

      const rawSnippet = typeof item.snippet === 'string' ? item.snippet : '';
      const plainSnippet = cheerio.load(rawSnippet).text();
      const wikiUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
      results.push({
        title: truncateText(title, 90),
        url: wikiUrl,
        domain: 'en.wikipedia.org',
        snippet:
          plainSnippet.trim().length > 0
            ? truncateText(plainSnippet, 180)
            : 'Wikipedia article result.',
      });
    }

    return results.length > 0 ? results : null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] wikipedia api failed: ${formatErrorMessage(error)}`);
    return null;
  }
}

export async function runWebSearch(rawQuery: string): Promise<SearchResponse | null> {
  const query = normalizeSearchQuery(rawQuery);
  const redis = getRedisClient();
  const cacheKey = buildSearchCacheKey(query);

  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(cacheKey);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as {
          engine: string;
          overview: SearchOverview | null;
          results: SearchResultItem[];
        };
        if (Array.isArray(parsed.results) && parsed.results.length > 0) {
          return {
            engine: parsed.engine,
            cached: true,
            overview: parsed.overview ?? null,
            results: parsed.results,
          };
        }
      }
    } catch (error: unknown) {
      logger.warn(`[googlesearch] redis cache read failed: ${formatErrorMessage(error)}`);
    }
  }

  // fetch overview/thumbnail in parallel with web search so it adds zero latency
  const overviewPromise = fetchInstantOverview(query);

  let engine = 'Google WML';
  let results = await fetchGoogleWml(query);

  if (results === null) {
    engine = 'Bing';
    results = await fetchBingHtml(query);
  }

  if (results === null) {
    engine = 'DuckDuckGo';
    results = await fetchDuckDuckGoHtml(query);
  }

  if (results === null) {
    engine = 'Wikipedia';
    results = await fetchWikipediaSearch(query);
  }

  const overview = await overviewPromise;

  if (results === null && overview !== null && overview.url.length > 0) {
    engine = overview.source;
    results = [
      {
        title: truncateText(query, 90),
        url: overview.url,
        domain: extractDomain(overview.url),
        snippet: overview.text,
      },
    ];
  }

  if (results === null) {
    return null;
  }

  if (redis.isAvailable()) {
    try {
      await redis.set(
        cacheKey,
        JSON.stringify({ engine, overview, results }),
        SEARCH_CACHE_TTL_SECONDS,
      );
    } catch (error: unknown) {
      logger.warn(`[googlesearch] redis cache write failed: ${formatErrorMessage(error)}`);
    }
  }

  return {
    engine,
    cached: false,
    overview,
    results,
  };
}

export default {
  data: new SlashCommandBuilder()
    .setName('searchgoogle')
    .setDescription('Search the web quickly and display clean results')
    .setIntegrationTypes(0, 1)
    .setContexts(0, 1, 2)
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('What you want to search for')
        .setRequired(true)
        .setMaxLength(250),
    ),
  category: 'utility',
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const query = interaction.options.getString('query', true).trim();
    if (query.length === 0) {
      await interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Query Required',
            description: 'Provide a search query to look up.',
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply();
    }

    try {
      const response = await runWebSearch(query);
      if (response === null) {
        await interaction.editReply({
          embeds: [
            createPlainEmbed({
              title: 'No Search Results',
              description: `Could not retrieve web results for "${query}" right now. Please try again shortly.`,
            }),
          ],
        });
        return;
      }

      const sections: string[] = [];
      if (response.overview !== null && response.overview.text.length > 0) {
        const sourceLink =
          response.overview.url.length > 0
            ? ` ([${response.overview.source}](${response.overview.url}))`
            : '';
        sections.push(`**Overview**${sourceLink}\n${response.overview.text}`);
      }

      const resultBlocks = response.results.map((item, idx) => {
        const domainLine = item.domain.length > 0 ? `\`${item.domain}\` - ` : '';
        return `**${String(idx + 1)}. [${item.title}](${item.url})**\n${domainLine}${item.snippet}`;
      });

      // keep embed description safely under discord's 4096-character cap
      let description = sections.join('\n\n');
      for (const block of resultBlocks) {
        const candidate = description.length > 0 ? `${description}\n\n${block}` : block;
        if (candidate.length > 3950) break;
        description = candidate;
      }

      const embed = createPlainEmbed({
        title: `Search: ${truncateText(query, 80)}`,
        description,
        footer: `${String(response.results.length)} results${response.cached ? ' (cached)' : ''}`,
        timestamp: true,
      });

      if (response.overview?.thumbnailUrl !== undefined) {
        embed.setThumbnail(response.overview.thumbnailUrl);
      }

      // attach interactive preview buttons for the top results routed via buttonHandler
      const now = Date.now();
      const expiresAt = now + SEARCH_CACHE_TTL_SECONDS * 1000;
      const previewRow = new ActionRowBuilder<ButtonBuilder>();
      const previewSlice = response.results.slice(0, MAX_PREVIEW_BUTTONS);

      for (let i = 0; i < previewSlice.length; i += 1) {
        const item = previewSlice[i];
        if (item === undefined) continue;
        const customId = `${SEARCH_PREVIEW_PREFIX}${String(i + 1)}:${String(now)}:${interaction.id.slice(-6)}`;
        await savePersistentButton({
          customId,
          type: 'search_preview',
          guildId: interaction.guildId ?? 'dm',
          userId: interaction.user.id,
          authorizedIds: [],
          createdAt: now,
          expiresAt,
          data: {
            url: item.url,
            title: item.title,
            snippet: item.snippet,
          },
        });
        previewRow.addComponents(
          new ButtonBuilder()
            .setCustomId(customId)
            .setLabel(`Preview #${String(i + 1)}`)
            .setStyle(ButtonStyle.Secondary),
        );
      }

      await interaction.editReply({
        embeds: [embed],
        components: previewSlice.length > 0 ? [previewRow] : [],
      });
    } catch (error: unknown) {
      logger.error(`[/googlesearch] command failed: ${formatErrorMessage(error)}`);
      await interaction.editReply({
        embeds: [
          createPlainEmbed({
            title: 'Search Failed',
            description: 'An unexpected error occurred while searching the web.',
          }),
        ],
      });
    }
  },
};
