import dns from 'dns/promises';
import net from 'net';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { createCanvas, loadImage, SKRSContext2D } from '@napi-rs/canvas';
import { registerFonts } from './canvasFonts';
import { logger } from './logger';

const PAGE_FETCH_TIMEOUT_MS = 5000;
const IMAGE_FETCH_TIMEOUT_MS = 2500;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export interface PageSnapshot {
  url: string;
  domain: string;
  title: string;
  siteName: string;
  description: string;
  imageUrl: string | null;
  headings: string[];
  paragraphs: string[];
}

export interface PreviewFallback {
  title?: string;
  snippet?: string;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    const [a = 0, b = 0] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(lower.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

// validates that a target url is public http/https and does not resolve to local or private networks
export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs can be previewed.');
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Local or internal hostnames cannot be previewed.');
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or reserved IP addresses cannot be previewed.');
    }
    return parsed;
  }

  const resolved = await dns.lookup(host, { all: true });
  if (resolved.length === 0) {
    throw new Error('Could not resolve hostname.');
  }
  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Target hostname resolved to a private or reserved IP.');
    }
  }
  return parsed;
}

function cleanText(raw: string, maxLen: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 3).trimEnd()}...`;
}

// fetches reddit post json directly when previewing a reddit.com/r/.../comments/... thread
async function tryFetchRedditPostSnapshot(safeUrl: URL): Promise<PageSnapshot | null> {
  const host = safeUrl.hostname.toLowerCase();
  if (!host.endsWith('reddit.com') || !safeUrl.pathname.includes('/comments/')) {
    return null;
  }

  try {
    const cleanPath = safeUrl.pathname.replace(/\/+$/, '');
    const jsonUrl = `https://www.reddit.com${cleanPath}.json?raw_json=1&limit=3`;
    const resp = await axios.get<unknown>(jsonUrl, {
      timeout: PAGE_FETCH_TIMEOUT_MS,
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        Accept: 'application/json',
      },
    });

    if (!Array.isArray(resp.data) || resp.data.length === 0) {
      return null;
    }

    const postData = resp.data[0]?.data?.children?.[0]?.data;
    if (typeof postData !== 'object' || postData === null) {
      return null;
    }

    const subreddit = typeof postData.subreddit_name_prefixed === 'string'
      ? postData.subreddit_name_prefixed
      : 'reddit.com';
    const author = typeof postData.author === 'string' ? `u/${postData.author}` : '';
    const score = typeof postData.score === 'number' ? `${String(postData.score)} upvotes` : '';
    const commentsCount =
      typeof postData.num_comments === 'number' ? `${String(postData.num_comments)} comments` : '';

    const metaBits = [author, score, commentsCount].filter((b) => b.length > 0);
    const title = cleanText(String(postData.title ?? 'Reddit Post'), 130);
    const selftext = typeof postData.selftext === 'string' ? cleanText(postData.selftext, 420) : '';

    const topCommentBody =
      typeof resp.data[1]?.data?.children?.[0]?.data?.body === 'string'
        ? cleanText(resp.data[1].data.children[0].data.body, 220)
        : '';

    const paragraphs: string[] = [];
    if (selftext.length > 0) paragraphs.push(selftext);
    if (topCommentBody.length > 0) paragraphs.push(`Top comment: ${topCommentBody}`);

    const rawPreviewImg = postData.preview?.images?.[0]?.source?.url;
    let imageUrl: string | null = null;
    if (typeof rawPreviewImg === 'string' && rawPreviewImg.startsWith('http')) {
      try {
        await assertSafePublicUrl(rawPreviewImg);
        imageUrl = rawPreviewImg;
      } catch {
        imageUrl = null;
      }
    }

    return {
      url: safeUrl.toString(),
      domain: 'reddit.com',
      title,
      siteName: subreddit,
      description: metaBits.join('  |  '),
      imageUrl,
      headings: [],
      paragraphs,
    };
  } catch {
    return null;
  }
}

// fetches html and extracts title, opengraph metadata, json-ld, headings, and readable body excerpts
export async function fetchPageSnapshot(
  rawUrl: string,
  fallback: PreviewFallback = {},
): Promise<PageSnapshot> {
  const safeUrl = await assertSafePublicUrl(rawUrl);

  const redditSnap = await tryFetchRedditPostSnapshot(safeUrl);
  if (redditSnap !== null) {
    return redditSnap;
  }

  const resp = await axios.get<string>(safeUrl.toString(), {
    timeout: PAGE_FETCH_TIMEOUT_MS,
    maxContentLength: MAX_HTML_BYTES,
    headers: {
      'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    },
    responseType: 'text',
  });

  const html = typeof resp.data === 'string' ? resp.data : '';
  const $ = cheerio.load(html);

  // extract json-ld description/headline before stripping script tags
  let ldHeadline = '';
  let ldDescription = '';
  $('script[type="application/ld+json"]').each((_, el) => {
    if (ldDescription.length > 0) return false;
    try {
      const parsed = JSON.parse($(el).text()) as Record<string, unknown>;
      if (typeof parsed.headline === 'string' && ldHeadline.length === 0) {
        ldHeadline = parsed.headline;
      }
      if (typeof parsed.description === 'string') {
        ldDescription = parsed.description;
      } else if (typeof parsed.articleBody === 'string') {
        ldDescription = parsed.articleBody;
      }
    } catch {
      // ignore malformed ld+json blocks
    }
    return undefined;
  });

  // strip script, style, nav, and footer noise before reading paragraphs
  $('script, style, noscript, svg, nav, footer, header, aside').remove();

  const ogTitle = $('meta[property="og:title"]').attr('content') ?? '';
  const docTitle = $('title').first().text() ?? '';
  const rawTitle = ogTitle || ldHeadline || docTitle || fallback.title || safeUrl.hostname;
  const title = cleanText(
    rawTitle.toLowerCase() === 'reddit' && fallback.title ? fallback.title : rawTitle,
    120,
  );

  const ogSite = $('meta[property="og:site_name"]').attr('content') ?? '';
  const domain = safeUrl.hostname.replace(/^www\./, '');
  const siteName = cleanText(ogSite || domain, 48);

  const ogDesc = $('meta[property="og:description"]').attr('content') ?? '';
  const metaDesc = $('meta[name="description"]').attr('content') ?? '';
  const description = cleanText(ogDesc || metaDesc || ldDescription, 260);

  const rawImage =
    $('meta[property="og:image"]').attr('content') ??
    $('meta[name="twitter:image"]').attr('content') ??
    '';

  let imageUrl: string | null = null;
  if (rawImage.trim().length > 0) {
    try {
      const resolvedImg = new URL(rawImage.trim(), safeUrl);
      await assertSafePublicUrl(resolvedImg.toString());
      imageUrl = resolvedImg.toString();
    } catch {
      imageUrl = null;
    }
  }

  const headings: string[] = [];
  $('h1, h2').each((_, el) => {
    if (headings.length >= 3) return false;
    const text = cleanText($(el).text(), 90);
    if (text.length >= 3 && text.toLowerCase() !== title.toLowerCase() && !headings.includes(text)) {
      headings.push(text);
    }
    return undefined;
  });

  const paragraphs: string[] = [];
  $('p').each((_, el) => {
    if (paragraphs.length >= 4) return false;
    const text = cleanText($(el).text(), 260);
    if (
      text.length >= 45 &&
      !text.toLowerCase().includes('cookie') &&
      !text.toLowerCase().includes('javascript is required') &&
      !paragraphs.includes(text)
    ) {
      paragraphs.push(text);
    }
    return undefined;
  });

  if (paragraphs.length === 0 && typeof fallback.snippet === 'string' && fallback.snippet.trim().length > 0) {
    paragraphs.push(cleanText(fallback.snippet, 300));
  }

  return {
    url: safeUrl.toString(),
    domain,
    title,
    siteName,
    description,
    imageUrl,
    headings,
    paragraphs,
  };
}

function wrapTextLines(
  ctx: SKRSContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current.length > 0 ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current.length > 0) {
        lines.push(current);
        if (lines.length >= maxLines) {
          break;
        }
      }
      current = word;
    }
  }

  if (lines.length < maxLines && current.length > 0) {
    lines.push(current);
  }

  if (lines.length === maxLines && words.length > 0) {
    const last = lines[maxLines - 1] ?? '';
    if (ctx.measureText(last).width > maxWidth - 18) {
      lines[maxLines - 1] = `${last.slice(0, Math.max(0, last.length - 4))}...`;
    }
  }

  return lines;
}

function drawRoundedRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function tryLoadHeroImage(imageUrl: string | null) {
  if (imageUrl === null) return null;
  try {
    const resp = await axios.get<ArrayBuffer>(imageUrl, {
      timeout: IMAGE_FETCH_TIMEOUT_MS,
      maxContentLength: MAX_IMAGE_BYTES,
      responseType: 'arraybuffer',
      headers: {
        'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
      },
    });
    const contentType = String(resp.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('image/')) {
      return null;
    }
    return await loadImage(Buffer.from(resp.data));
  } catch {
    return null;
  }
}

// renders a clean browser-style reader preview png from fetched page metadata and content
export async function renderWebPreviewPng(
  rawUrl: string,
  fallback: PreviewFallback = {},
): Promise<{
  buffer: Buffer;
  snapshot: PageSnapshot;
}> {
  await registerFonts();
  const snapshot = await fetchPageSnapshot(rawUrl, fallback);
  const heroImage = await tryLoadHeroImage(snapshot.imageUrl);

  const width = 1000;
  const maxHeight = 620;
  const measureCanvas = createCanvas(width, maxHeight);
  const mCtx = measureCanvas.getContext('2d');

  // pre-measure content to size the card tightly without empty trailing space
  let contentWidth = width - 84;
  if (heroImage !== null) {
    contentWidth = width - 84 - 290 - 24;
  }

  mCtx.font = '700 28px Inter, sans-serif';
  const titleLines = wrapTextLines(mCtx, snapshot.title, contentWidth, 3);
  mCtx.font = '400 18px Inter, sans-serif';
  const descLines =
    snapshot.description.length > 0 ? wrapTextLines(mCtx, snapshot.description, contentWidth, 4) : [];

  let headerEndY = 114 + 32 + titleLines.length * 34 + (descLines.length > 0 ? 6 + descLines.length * 25 : 0);
  headerEndY = Math.max(headerEndY + 18, heroImage !== null ? 304 : headerEndY + 18);

  const fullWidth = width - 84;
  let bodyY = headerEndY + 28;

  mCtx.font = '600 17px Inter, sans-serif';
  const wrappedHeadings =
    snapshot.headings.length > 0
      ? wrapTextLines(mCtx, cleanText(`Topics: ${snapshot.headings.join('  |  ')}`, 110), fullWidth, 2)
      : [];
  if (wrappedHeadings.length > 0) {
    bodyY += wrappedHeadings.length * 24 + 6;
  }

  mCtx.font = '400 16px Inter, sans-serif';
  const bodyText =
    snapshot.paragraphs.length > 0
      ? snapshot.paragraphs.join(' ')
      : snapshot.description.length === 0
        ? 'No readable article body was exposed by this page.'
        : '';
  const bodyLines = bodyText.length > 0 ? wrapTextLines(mCtx, bodyText, fullWidth, 8) : [];
  if (bodyLines.length > 0) {
    bodyY += bodyLines.length * 23;
  }

  const height = Math.max(360, Math.min(maxHeight, bodyY + 68));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // outer dark background
  ctx.fillStyle = '#111216';
  ctx.fillRect(0, 0, width, height);

  // main card container
  drawRoundedRect(ctx, 20, 20, width - 40, height - 40, 16);
  ctx.fillStyle = '#1a1c23';
  ctx.fill();
  ctx.strokeStyle = '#2d313d';
  ctx.lineWidth = 2;
  ctx.stroke();

  // top browser bar
  drawRoundedRect(ctx, 36, 36, width - 72, 46, 10);
  ctx.fillStyle = '#12141a';
  ctx.fill();

  ctx.font = '600 16px Inter, sans-serif';
  ctx.fillStyle = '#9aa3b2';
  const displayUrl = cleanText(snapshot.url, 86);
  ctx.fillText(displayUrl, 54, 65);

  const contentX = 42;
  let cursorY = 114;

  // optional hero thumbnail on the right side
  if (heroImage !== null) {
    const thumbW = 290;
    const thumbH = 176;
    const thumbX = width - 42 - thumbW;
    const thumbY = 104;

    ctx.save();
    drawRoundedRect(ctx, thumbX, thumbY, thumbW, thumbH, 12);
    ctx.clip();
    ctx.drawImage(heroImage, thumbX, thumbY, thumbW, thumbH);
    ctx.restore();
  }

  // site name badge
  ctx.font = '700 15px Inter, sans-serif';
  ctx.fillStyle = '#7dd3fc';
  ctx.fillText(snapshot.siteName.toUpperCase(), contentX, cursorY);
  cursorY += 32;

  // page title
  ctx.font = '700 28px Inter, sans-serif';
  ctx.fillStyle = '#f3f4f6';
  for (const line of titleLines) {
    ctx.fillText(line, contentX, cursorY);
    cursorY += 34;
  }

  // description
  if (descLines.length > 0) {
    cursorY += 6;
    ctx.font = '400 18px Inter, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    for (const line of descLines) {
      ctx.fillText(line, contentX, cursorY);
      cursorY += 25;
    }
  }

  cursorY = headerEndY;

  // divider line
  ctx.strokeStyle = '#2a2e39';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(42, cursorY);
  ctx.lineTo(width - 42, cursorY);
  ctx.stroke();
  cursorY += 28;

  if (wrappedHeadings.length > 0) {
    ctx.font = '600 17px Inter, sans-serif';
    ctx.fillStyle = '#e2e8f0';
    for (const line of wrappedHeadings) {
      ctx.fillText(line, 42, cursorY);
      cursorY += 24;
    }
    cursorY += 6;
  }

  if (bodyLines.length > 0) {
    ctx.font = '400 16px Inter, sans-serif';
    ctx.fillStyle = '#94a3b8';
    for (const line of bodyLines) {
      ctx.fillText(line, 42, cursorY);
      cursorY += 23;
    }
  }

  // subtle footer
  ctx.font = '500 14px Inter, sans-serif';
  ctx.fillStyle = '#64748b';
  ctx.fillText('Aero Web Preview  |  Read-only HTML snapshot', 42, height - 34);

  logger.debug(`[webPreviewCanvas] rendered preview for ${snapshot.domain}`);
  return {
    buffer: canvas.toBuffer('image/png'),
    snapshot,
  };
}
