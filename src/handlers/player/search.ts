// @ts-nocheck
import { getNode } from "./manager";
import { SOURCE_INFO } from "./embeds";
/**
 * Normalize track structure from lavalink-client to flat format
 * lavalink-client uses track.info.* but we want track.title directly
 */
function normalizeTrack(track: any, requester: any) {
  // attach convenience properties directly to track instance so prototype and resolve method remain intact
  track.title = track.info?.title || track.title || 'Unknown';
  track.author = track.info?.author || track.author || 'Unknown';
  track.duration = track.info?.length || track.info?.duration || track.duration || 0;
  track.uri = track.info?.uri || track.uri;
  track.artworkUrl = track.info?.artworkUrl || track.thumbnail || null;
  track.sourceName = track.info?.sourceName || track.sourceName || 'unknown';
  track.isrc = track.info?.isrc || null;
  track.isSeekable = track.info?.isSeekable ?? true;
  track.isStream = track.info?.isStream ?? false;
  track.requester = requester;
  track.sourceInfo = SOURCE_INFO[track.info?.sourceName || track.sourceName] || SOURCE_INFO.http;
  return track;
}

function getOrderedConnectedNodes(client: any): any[] {
  const nodes = Array.from(client?.lavalink?.nodeManager?.nodes?.values?.() ?? []).filter(
    (n: any) => n?.connected === true,
  );
  const primary = getNode(client);
  if (!primary) return nodes;
  return [primary, ...nodes.filter((n: any) => n.id !== primary.id)];
}

async function searchAcrossNodes(client: any, searchQuery: string, requester: any) {
  const nodes = getOrderedConnectedNodes(client);
  if (nodes.length === 0) {
    throw new Error('No available Lavalink nodes');
  }

  let lastError: any = null;
  for (const node of nodes) {
    try {
      console.log(`   Trying node: ${node.id}`);
      const result = await node.search({ query: searchQuery }, requester);
      if (result?.tracks?.length > 0) {
        console.log(`   Found ${result.tracks.length} track(s) on node ${node.id}`);
        return { result, nodeId: node.id };
      }
    } catch (err: any) {
      lastError = err;
      console.warn(`   Node ${node.id} search failed: ${err?.message ?? err}`);
    }
  }

  throw lastError ?? new Error('No tracks found');
}

/**
 * Search for tracks using primary method across connected Lavalink nodes
 */
async function searchTrack(client: any, query: any, requester: any, source: string = 'spotify') {
  console.log(`\n🔍 Searching for: "${query}" (source: ${source})`);
  try {
    let searchQuery;

    // Check if it's a direct URL
    if (query.includes('spotify.com') || query.includes('youtube.com') || query.includes('youtu.be') || query.includes('soundcloud.com')) {
      searchQuery = query;
    } else {
      const prefixes = {
        spotify: 'spsearch:',
        youtube: 'ytsearch:',
        soundcloud: 'scsearch:',
        bandcamp: 'bcsearch:'
      };
      searchQuery = `${prefixes[source] || 'ytsearch:'}${query}`;
    }
    console.log(`   Actual query: ${searchQuery}`);

    const { result, nodeId } = await searchAcrossNodes(client, searchQuery, requester);

    // Normalize all tracks and record which node resolved them
    const normalizedTracks = result.tracks.map((track: any) => {
      const normalized = normalizeTrack(track, requester);
      normalized.searchNodeId = nodeId;
      return normalized;
    });
    return {
      data: normalizedTracks,
      loadType: result.loadType || 'search',
      nodeId,
    };
  } catch (error: any) {
    console.error('❌ Search error:', error.message);
    throw error;
  }
}

/**
 * Search with alternative source as fallback across connected Lavalink nodes
 */
async function searchTrackAlternative(client: any, query: any, requester: any, source: string = 'spotify') {
  console.log(`\n🔍 [ALT] Searching for: "${query}" (source: ${source})`);
  try {
    let searchQuery;
    if (query.includes('spotify.com') || query.includes('youtube.com') || query.includes('youtu.be') || query.includes('soundcloud.com')) {
      searchQuery = query;
    } else {
      const prefixes = {
        spotify: 'spsearch:',
        youtube: 'ytsearch:',
        soundcloud: 'scsearch:',
        bandcamp: 'bcsearch:'
      };
      searchQuery = `${prefixes[source] || 'ytsearch:'}${query}`;
    }
    console.log(`   Actual query: ${searchQuery}`);
    const { result, nodeId } = await searchAcrossNodes(client, searchQuery, requester);
    const normalizedTracks = result.tracks.map((track: any) => {
      const normalized = normalizeTrack(track, requester);
      normalized.searchNodeId = nodeId;
      return normalized;
    });
    return {
      data: normalizedTracks,
      loadType: result.loadType || 'search',
      nodeId,
    };
  } catch (error: any) {
    console.error('❌ [ALT] Search error:', error.message);
    throw error;
  }
}

/**
 * Smart multi-source search - tries Spotify then YouTube
 */
async function smartSearch(client: any, query: any, requester: any) {
  console.log(`\n🔍 Smart search for: "${query}"`);

  // Direct URL handling
  if (query.includes('spotify.com') || query.includes('youtube.com') || query.includes('youtu.be') || query.includes('soundcloud.com')) {
    try {
      return await searchTrack(client, query, requester);
    } catch (error: any) {
      console.log(`   ⚠️ Direct URL failed: ${error.message}`);
      try {
        return await searchTrackAlternative(client, query, requester);
      } catch (altError: any) {
        throw new Error(`Failed to load URL: ${error.message}`);
      }
    }
  }

  // Try Spotify first
  try {
    console.log('   Trying Spotify first...');
    const spotifyResult = await searchTrack(client, query, requester, 'spotify');
    if (spotifyResult?.data?.length) {
      console.log('   ✅ Found on Spotify!');
      return spotifyResult;
    }
  } catch (error: any) {
    console.log(`   ⚠️ Spotify failed: ${error.message}`);
  }

  // Fallback to YouTube
  try {
    console.log('   Falling back to YouTube...');
    const youtubeResult = await searchTrack(client, query, requester, 'youtube');
    if (youtubeResult?.data?.length) {
      console.log('   ✅ Found on YouTube!');
      return youtubeResult;
    }
  } catch (error: any) {
    console.log(`   ⚠️ YouTube failed: ${error.message}`);
  }
  throw new Error('No tracks found on Spotify or YouTube');
}
export { normalizeTrack, searchTrack, searchTrackAlternative, smartSearch };
export default {
  normalizeTrack,
  searchTrack,
  searchTrackAlternative,
  smartSearch
};