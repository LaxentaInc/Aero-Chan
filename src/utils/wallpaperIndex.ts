import fs from 'fs';
import path from 'path';
import { logger } from './logger';

export interface WallpaperEntry {
  url: string;
  title: string;
  tags: string[];
  source: string;
}

interface RawIndexFile {
  version: number;
  builtAt: string;
  totalEntries: number;
  totalTags: number;
  tags: string[];
  prefixes: string[];
  entries: [number, string, string, string[], string][];
}

export interface LoadedWallpaperIndex {
  entries: WallpaperEntry[];
  tags: string[];
  builtAt: string;
  tagIndex: Map<string, number[]>;
}

const DEFAULT_INDEX_PATH = path.resolve(
  'C:\\Users\\MY-PC\\Documents\\Colorwall-Site\\data\\wallpapers.json',
);

export const POPULAR_WALLPAPER_QUERIES = [
  'anime',
  'nature',
  'night',
  'architecture',
  'space',
  'minimal',
  'cyberpunk',
  'water',
];

let cachedIndex: LoadedWallpaperIndex | null = null;

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveIndexPath(): string | null {
  const candidates = [
    process.env.COLORWALL_INDEX_PATH,
    DEFAULT_INDEX_PATH,
    path.join(process.cwd(), 'data', 'wallpapers.json'),
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

// lazily loads and indexes colorwall's pre-built wallpaper archive once on first command use
export function getWallpaperIndex(): LoadedWallpaperIndex | null {
  if (cachedIndex !== null) {
    return cachedIndex;
  }

  const indexPath = resolveIndexPath();
  if (indexPath === null) {
    logger.warn('[wallpaperIndex] wallpapers.json not found on disk');
    return null;
  }

  try {
    const startMs = Date.now();
    const raw = fs.readFileSync(indexPath, 'utf8');
    const data = JSON.parse(raw) as RawIndexFile;

    const entries: WallpaperEntry[] = data.entries.map(
      ([prefixIdx, filename, title, tags, source]) => ({
        url: `${data.prefixes[prefixIdx] ?? ''}${filename}`,
        title: title || filename,
        tags: Array.isArray(tags) ? tags : [],
        source: source || 'archive',
      }),
    );

    const tagIndex = new Map<string, number[]>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      for (const tag of entry.tags) {
        const lower = tag.toLowerCase();
        let list = tagIndex.get(lower);
        if (list === undefined) {
          list = [];
          tagIndex.set(lower, list);
        }
        list.push(i);
      }
    }

    cachedIndex = {
      entries,
      tags: Array.isArray(data.tags) ? data.tags : [],
      builtAt: data.builtAt || '',
      tagIndex,
    };

    logger.info(
      `[wallpaperIndex] loaded ${entries.length.toLocaleString()} wallpapers and ${tagIndex.size.toLocaleString()} tags in ${String(Date.now() - startMs)}ms`,
    );
    return cachedIndex;
  } catch (error: unknown) {
    logger.error(`[wallpaperIndex] failed to load index: ${formatErrorMessage(error)}`);
    return null;
  }
}

// searches wallpapers by exact tag fast-path first, then partial tag, title, and subsequence matches
export function searchWallpapers(query: string, idx: LoadedWallpaperIndex): WallpaperEntry[] {
  const q = query.toLowerCase().trim();
  if (q.length === 0) {
    return idx.entries;
  }

  const exactIndices = idx.tagIndex.get(q);
  if (exactIndices !== undefined && exactIndices.length > 0) {
    const out: WallpaperEntry[] = [];
    for (const entryIdx of exactIndices) {
      const entry = idx.entries[entryIdx];
      if (entry !== undefined) {
        out.push(entry);
      }
    }
    return out;
  }

  const scored: { entry: WallpaperEntry; score: number }[] = [];
  const maxScanMatches = 500;

  for (let i = 0; i < idx.entries.length; i += 1) {
    const entry = idx.entries[i];
    if (entry === undefined) continue;

    let score = 0;
    for (let j = 0; j < entry.tags.length; j += 1) {
      if (entry.tags[j]?.toLowerCase().includes(q)) {
        score = 7;
        break;
      }
    }

    if (score === 0 && entry.title.toLowerCase().includes(q)) {
      score = 5;
    }

    if (score === 0 && q.length >= 3) {
      const titleLower = entry.title.toLowerCase();
      let qi = 0;
      for (let ti = 0; ti < titleLower.length && qi < q.length; ti += 1) {
        if (q[qi] === titleLower[ti]) qi += 1;
      }
      if (qi === q.length) {
        score = 2;
      }
    }

    if (score > 0) {
      scored.push({ entry, score });
      if (scored.length >= maxScanMatches && score === 7) {
        // cap linear scan results once we have plenty of strong tag matches
        break;
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.entry);
}

// returns up to 25 matching tags for discord slash command autocomplete
export function suggestWallpaperTags(prefix: string, idx: LoadedWallpaperIndex): string[] {
  const q = prefix.toLowerCase().trim();
  if (q.length === 0) {
    return POPULAR_WALLPAPER_QUERIES.filter((t) => idx.tagIndex.has(t));
  }

  const startsWithMatches: string[] = [];
  const containsMatches: string[] = [];

  for (const tag of idx.tags) {
    const lower = tag.toLowerCase();
    if (lower.startsWith(q)) {
      startsWithMatches.push(tag);
      if (startsWithMatches.length >= 25) break;
    } else if (containsMatches.length < 25 && lower.includes(q)) {
      containsMatches.push(tag);
    }
  }

  return [...startsWithMatches, ...containsMatches].slice(0, 25);
}
