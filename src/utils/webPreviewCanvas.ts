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

// fetches html and extracts title, opengraph metadata, headings, and readable body excerpts
export async function fetchPageSnapshot(rawUrl: string): Promise<PageSnapshot> {
  const safeUrl = await assertSafePublicUrl(rawUrl);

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

  // strip script, style, nav, and footer noise before reading paragraphs
  $('script, style, noscript, svg, nav, footer, header, aside').remove();

  const ogTitle = $('meta[property="og:title"]').attr('content') ?? '';
  const docTitle = $('title').first().text() ?? '';
  const title = cleanText(ogTitle || docTitle || safeUrl.hostname, 120);

  const ogSite = $('meta[property="og:site_name"]').attr('content') ?? '';
  const domain = safeUrl.hostname.replace(/^www\./, '');
  const siteName = cleanText(ogSite || domain, 48);

  const ogDesc = $('meta[property="og:description"]').attr('content') ?? '';
  const metaDesc = $('meta[name="description"]').attr('content') ?? '';
  const description = cleanText(ogDesc || metaDesc, 260);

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
export async function renderWebPreviewPng(rawUrl: string): Promise<{
  buffer: Buffer;
  snapshot: PageSnapshot;
}> {
  await registerFonts();
  const snapshot = await fetchPageSnapshot(rawUrl);
  const heroImage = await tryLoadHeroImage(snapshot.imageUrl);

  const width = 1000;
  const height = 620;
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

  let contentX = 42;
  let contentWidth = width - 84;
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

    contentWidth = width - 84 - thumbW - 24;
  }

  // site name badge
  ctx.font = '700 15px Inter, sans-serif';
  ctx.fillStyle = '#7dd3fc';
  ctx.fillText(snapshot.siteName.toUpperCase(), contentX, cursorY);
  cursorY += 32;

  // page title
  ctx.font = '700 28px Inter, sans-serif';
  ctx.fillStyle = '#f3f4f6';
  const titleLines = wrapTextLines(ctx, snapshot.title, contentWidth, 3);
  for (const line of titleLines) {
    ctx.fillText(line, contentX, cursorY);
    cursorY += 34;
  }

  // description
  if (snapshot.description.length > 0) {
    cursorY += 6;
    ctx.font = '400 18px Inter, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    const descLines = wrapTextLines(ctx, snapshot.description, contentWidth, 4);
    for (const line of descLines) {
      ctx.fillText(line, contentX, cursorY);
      cursorY += 25;
    }
  }

  // move below hero image if needed before full-width article body
  cursorY = Math.max(cursorY + 18, heroImage !== null ? 304 : cursorY + 18);

  // divider line
  ctx.strokeStyle = '#2a2e39';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(42, cursorY);
  ctx.lineTo(width - 42, cursorY);
  ctx.stroke();
  cursorY += 28;

  const fullWidth = width - 84;

  if (snapshot.headings.length > 0 && cursorY < height - 110) {
    ctx.font = '600 17px Inter, sans-serif';
    ctx.fillStyle = '#e2e8f0';
    const headingsLine = cleanText(`Topics: ${snapshot.headings.join('  |  ')}`, 110);
    const wrappedHeadings = wrapTextLines(ctx, headingsLine, fullWidth, 2);
    for (const line of wrappedHeadings) {
      ctx.fillText(line, 42, cursorY);
      cursorY += 24;
    }
    cursorY += 6;
  }

  if (snapshot.paragraphs.length > 0 && cursorY < height - 70) {
    ctx.font = '400 16px Inter, sans-serif';
    ctx.fillStyle = '#94a3b8';
    const bodyText = snapshot.paragraphs.join(' ');
    const maxBodyLines = Math.max(1, Math.floor((height - 64 - cursorY) / 23));
    const bodyLines = wrapTextLines(ctx, bodyText, fullWidth, Math.min(8, maxBodyLines));
    for (const line of bodyLines) {
      ctx.fillText(line, 42, cursorY);
      cursorY += 23;
    }
  } else if (snapshot.description.length === 0 && cursorY < height - 70) {
    ctx.font = '400 16px Inter, sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('No readable article body was exposed by this page.', 42, cursorY);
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
