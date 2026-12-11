import crypto from 'crypto';
import axios from 'axios';
import * as cheerio from 'cheerio';
import {
  ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { getRedisClient } from '../../../utils/redisClient';

const SEARCH_CACHE_TTL_SECONDS = 900;
const SEARCH_TIMEOUT_MS = 6000;
const MAX_RESULTS = 5;

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchResponse {
  engine: string;
  cached: boolean;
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
  return `aero:search:${hash}`;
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

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

// tier 1: duckduckgo html endpoint parsed via cheerio without headless browser overhead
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
      logger.warn('[googlesearch] duckduckgo html returned anti-bot challenge; falling back');
      return null;
    }

    const $ = cheerio.load(html);
    const results: SearchResultItem[] = [];

    $('.result').each((_, el) => {
      if (results.length >= MAX_RESULTS) return false;
      const anchor = $(el).find('.result__a').first();
      const title = truncateText(anchor.text(), 90);
      const urlValue = unwrapDuckDuckGoUrl(anchor.attr('href') ?? '');
      const snippet = truncateText($(el).find('.result__snippet').text(), 220);

      if (title.length > 0 && urlValue.length > 0) {
        results.push({
          title,
          url: urlValue,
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
    if (html.includes('g-recaptcha') || html.includes('cf-turnstile')) {
      logger.warn('[googlesearch] bing returned anti-bot challenge; falling back');
      return null;
    }

    const $ = cheerio.load(html);
    const results: SearchResultItem[] = [];

    $('.b_algo').each((_, el) => {
      if (results.length >= MAX_RESULTS) return false;
      const anchor = $(el).find('h2 a').first();
      const title = truncateText(anchor.text(), 90);
      const href = anchor.attr('href') ?? '';
      const snippet = truncateText($(el).find('.b_caption p, p').first().text(), 220);

      if (title.length > 0 && href.startsWith('http')) {
        results.push({
          title,
          url: href,
          snippet: snippet.length > 0 ? snippet : 'No description available.',
        });
      }
      return undefined;
    });

    return results.length > 0 ? results : null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] bing html failed: ${formatErrorMessage(error)}`);
    return null;
  }
}

// tier 3: duckduckgo instant answer json api for quick factual summaries
async function fetchDuckDuckGoInstant(query: string): Promise<SearchResultItem[] | null> {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const resp = await axios.get<{
      Heading?: string;
      AbstractText?: string;
      AbstractURL?: string;
      RelatedTopics?: { Text?: string; FirstURL?: string }[];
    }>(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'application/json',
      },
    });

    const data = resp.data;
    const results: SearchResultItem[] = [];

    if (
      typeof data?.AbstractText === 'string' &&
      data.AbstractText.trim().length > 0 &&
      typeof data.AbstractURL === 'string' &&
      data.AbstractURL.startsWith('http')
    ) {
      results.push({
        title: truncateText(data.Heading || query, 90),
        url: data.AbstractURL,
        snippet: truncateText(data.AbstractText, 240),
      });
    }

    if (Array.isArray(data?.RelatedTopics)) {
      for (const topic of data.RelatedTopics) {
        if (results.length >= MAX_RESULTS) break;
        if (
          typeof topic?.Text === 'string' &&
          topic.Text.trim().length > 0 &&
          typeof topic.FirstURL === 'string' &&
          topic.FirstURL.startsWith('http')
        ) {
          results.push({
            title: truncateText(topic.Text.split(' - ')[0] ?? query, 90),
            url: topic.FirstURL,
            snippet: truncateText(topic.Text, 200),
          });
        }
      }
    }

    return results.length > 0 ? results : null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] duckduckgo instant api failed: ${formatErrorMessage(error)}`);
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
      results.push({
        title: truncateText(title, 90),
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`,
        snippet:
          plainSnippet.trim().length > 0
            ? truncateText(plainSnippet, 220)
            : 'Wikipedia article result.',
      });
    }

    return results.length > 0 ? results : null;
  } catch (error: unknown) {
    logger.warn(`[googlesearch] wikipedia api failed: ${formatErrorMessage(error)}`);
    return null;
  }
}

export async function runWebSearch(query: string): Promise<SearchResponse | null> {
  const redis = getRedisClient();
  const cacheKey = buildSearchCacheKey(query);

  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(cacheKey);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as { engine: string; results: SearchResultItem[] };
        if (Array.isArray(parsed.results) && parsed.results.length > 0) {
          return {
            engine: parsed.engine,
            cached: true,
            results: parsed.results,
          };
        }
      }
    } catch (error: unknown) {
      logger.warn(`[googlesearch] redis cache read failed: ${formatErrorMessage(error)}`);
    }
  }

  let engine = 'DuckDuckGo';
  let results = await fetchDuckDuckGoHtml(query);

  if (results === null) {
    engine = 'Bing';
    results = await fetchBingHtml(query);
  }

  if (results === null) {
    engine = 'Instant Answer';
    results = await fetchDuckDuckGoInstant(query);
  }

  if (results === null) {
    engine = 'Wikipedia';
    results = await fetchWikipediaSearch(query);
  }

  if (results === null) {
    return null;
  }

  if (redis.isAvailable()) {
    try {
      await redis.set(
        cacheKey,
        JSON.stringify({ engine, results }),
        SEARCH_CACHE_TTL_SECONDS,
      );
    } catch (error: unknown) {
      logger.warn(`[googlesearch] redis cache write failed: ${formatErrorMessage(error)}`);
    }
  }

  return {
    engine,
    cached: false,
    results,
  };
}

export default {
  data: new SlashCommandBuilder()
    .setName('searchgoogle')
    .setDescription('Search the web quickly and display clean results')
    .setContexts(InteractionContextType.Guild)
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

      const description = response.results
        .map(
          (item, idx) =>
            `**${String(idx + 1)}. [${item.title}](${item.url})**\n${item.snippet}`,
        )
        .join('\n\n');

      await interaction.editReply({
        embeds: [
          createPlainEmbed({
            title: `Search: ${truncateText(query, 80)}`,
            description,
            footer: `Source: ${response.engine}${response.cached ? ' (cached)' : ''}`,
            timestamp: true,
          }),
        ],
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
