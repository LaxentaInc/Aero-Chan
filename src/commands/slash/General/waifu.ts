// @ts-nocheck
import { SlashCommandBuilder } from "discord.js";
import axios from "axios";
import cheerio from "cheerio";
// ========== GLOBAL CACHE (SHARED ACROSS ALL USERS) ==========
const scrapedImagesCache = {
  images: [],
  lastFetch: 0,
  isLoading: false,
  // Prevent multiple simultaneous scrapes
  CACHE_DURATION: 1000 * 60 * 120 // 2 hours FOR NOW
};

// Per-user cache ONLY to avoid showing same image twice to same user
const userRecentImages = new Map();
const USER_CACHE_SIZE = 50;

// ========== 4KWALLPAPERS SCRAPER ==========
async function scrape4kWallpapers() {
  const now = Date.now();

  // Return cached images if still valid (INSTANT)
  if (scrapedImagesCache.images.length > 0 && now - scrapedImagesCache.lastFetch < scrapedImagesCache.CACHE_DURATION) {
    return scrapedImagesCache.images;
  }

  // If cache expired but scraping already in progress, return empty (will use fallback)
  if (scrapedImagesCache.isLoading) {
    return scrapedImagesCache.images; // Return old cache or empty
  }

  // Start background scraping (non-blocking)
  startBackgroundScrape();

  // Return whatever we have (old cache or empty) - user gets instant response
  return scrapedImagesCache.images;
}

// Background scraper - runs asynchronously without blocking commands
function startBackgroundScrape() {
  scrapedImagesCache.isLoading = true;
  console.log('[4kwallpapers] 🔄 Starting background scrape (non-blocking)...');

  // Fire and forget - don't await
  (async () => {
    const images = [];
    const startTime = Date.now();
    try {
      // Scrape 50 random pages
      const randomPages = [];
      while (randomPages.length < 50) {
        const page = Math.floor(Math.random() * 100) + 1;
        if (!randomPages.includes(page)) randomPages.push(page);
      }
      for (const pageNum of randomPages) {
        try {
          const url = pageNum === 1 ? 'https://4kwallpapers.com/waifu-wallpapers/' : `https://4kwallpapers.com/waifu-wallpapers/?page=${pageNum}`;
          const {
            data
          } = await (axios.get(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              'Accept': 'text/html',
              'Referer': 'https://4kwallpapers.com/'
            },
            timeout: 8000
          }) as any);
          const $ = cheerio.load(data);
          $('link[itemprop="contentUrl"]').each((i: any, elem: any) => {
            const imageUrl = $(elem).attr('href');
            if (imageUrl && imageUrl.includes('4kwallpapers.com/images/wallpapers/')) {
              images.push(imageUrl);
            }
          });
        } catch (e: any) {
          // Silent fail for individual pages
        }

        // Minimal delay
        await new Promise((resolve: any) => setTimeout(resolve, 150));
      }

      // Update global cache
      scrapedImagesCache.images = images;
      scrapedImagesCache.lastFetch = Date.now();
      const duration = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`[4kwallpapers] ✅ Background scrape complete: ${images.length} images cached for 2 hours (took ${duration}s)`);
    } catch (error: any) {
      console.error('[4kwallpapers] Background scrape failed:', error.message);
    } finally {
      scrapedImagesCache.isLoading = false;
    }
  })(); // Immediately invoked async function
}

// ========== MULTI-SOURCE ANIME WAIFU FALLBACKS ==========
async function getFallbackWaifuImage(): Promise<string | null> {
  // 1. nekos.best (fast, reliable sfw anime endpoints)
  const nekosCategories = ['waifu', 'neko', 'kitsune'];
  const cat = nekosCategories[Math.floor(Math.random() * nekosCategories.length)];
  try {
    const resp = await (axios.get(`https://nekos.best/api/v2/${cat}`, {
      timeout: 3000,
      headers: { 'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)' },
    }) as any);
    const url = resp.data?.results?.[0]?.url;
    if (typeof url === 'string' && url.startsWith('http')) return url;
  } catch {
    // try next source
  }

  // 2. waifu.im public sfw search
  try {
    const resp = await (axios.get('https://api.waifu.im/search?included_tags=waifu&is_nsfw=false', {
      timeout: 3000,
      headers: { 'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)' },
    }) as any);
    const url = resp.data?.images?.[0]?.url;
    if (typeof url === 'string' && url.startsWith('http')) return url;
  } catch {
    // try next source
  }

  // 3. nekos.life sfw waifu
  try {
    const resp = await (axios.get('https://nekos.life/api/v2/img/waifu', {
      timeout: 3000,
      headers: { 'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)' },
    }) as any);
    const url = resp.data?.url;
    if (typeof url === 'string' && url.startsWith('http')) return url;
  } catch {
    // all fallbacks exhausted
  }

  return null;
}

// ========== COMMAND ==========
export default {
  data: new SlashCommandBuilder().setName('waifu').setDescription('Sends a random SFW anime waifu').setIntegrationTypes(0, 1).setContexts(0, 1, 2),
  async execute(interaction: any) {
    await interaction.deferReply();
    try {
      const userId = interaction.user.id;

      // Get user's recent images (or empty array)
      const userRecent = userRecentImages.get(userId) as any || [];
      let imageUrl = null;

      // 70% chance 4kwallpapers, 30% waifu.pics
      if (Math.random() < 0.7) {
        // Get from global cache (instant - doesn't block even if scraping)
        const cachedImages = await scrape4kWallpapers();
        if (cachedImages.length > 0) {
          // Filter out user's recent images
          const available = cachedImages.filter((url: any) => !userRecent.includes(url));
          if (available.length > 0) {
            imageUrl = available[Math.floor(Math.random() * available.length)];
          } else {
            // User has seen too many, just pick random
            imageUrl = cachedImages[Math.floor(Math.random() * cachedImages.length)];
          }
        }
        // If cachedImages is empty, imageUrl stays null and we fall through to waifu.pics
      }

      // Fallback to fast sfw waifu apis if 4kwallpapers cache is not ready
      if (!imageUrl) {
        imageUrl = await getFallbackWaifuImage();
      }

      // Update user's recent images
      if (imageUrl) {
        userRecent.push(imageUrl);
        if (userRecent.length > USER_CACHE_SIZE) {
          userRecent.shift();
        }
        userRecentImages.set(userId, userRecent);
        await interaction.editReply(imageUrl);
      } else {
        await interaction.editReply('All waifu sources failed. Please try again!');
      }
    } catch (error: any) {
      console.error('[waifu] Error:', error?.message ?? error);
      if (error?.code === 10008 || error?.code === 10062) return;
      try {
        await interaction.editReply('Something went wrong! Please try again.');
      } catch {
        // ignore reply failure if deferred message disappeared
      }
    }
  }
};