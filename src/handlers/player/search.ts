// @ts-nocheck
import axios from "axios";
import { getNode } from "./manager";
import { SOURCE_INFO } from "./embeds";

const MAX_SPOTIFY_PLAYLIST_TRACKS = 5000;
let cachedSpotifyToken: { token: string; expiresAt: number } | null = null;

// extracts spotify playlist id from open.spotify.com/playlist/<id> or spotify:playlist:<id>
function extractSpotifyPlaylistId(query: string): string | null {
  const urlMatch = /open\.spotify\.com\/(?:intl-[a-z]+\/)?playlist\/([a-zA-Z0-9]+)/.exec(query);
  if (urlMatch?.[1]) return urlMatch[1];
  const uriMatch = /^spotify:playlist:([a-zA-Z0-9]+)$/.exec(query.trim());
  return uriMatch?.[1] ?? null;
}

// extracts spotify album id from open.spotify.com/album/<id> or spotify:album:<id>
function extractSpotifyAlbumId(query: string): string | null {
  const urlMatch = /open\.spotify\.com\/(?:intl-[a-z]+\/)?album\/([a-zA-Z0-9]+)/.exec(query);
  if (urlMatch?.[1]) return urlMatch[1];
  const uriMatch = /^spotify:album:([a-zA-Z0-9]+)$/.exec(query.trim());
  return uriMatch?.[1] ?? null;
}

// loads spotify album tracks via spotify's public embed metadata (no premium required, preserves 1..N track order)
async function loadSpotifyAlbumFromEmbed(
  client: any,
  albumId: string,
  requester: any,
): Promise<{ data: any[]; loadType: string; nodeId: string | null; playlistName?: string } | null> {
  const utils = client?.lavalink?.utils;
  if (typeof utils?.buildUnresolvedTrack !== "function") {
    return null;
  }

  const resp = await axios.get(`https://open.spotify.com/embed/album/${albumId}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    timeout: 8000,
  });
  const html = typeof resp.data === "string" ? resp.data : String(resp.data || "");
  const markerSplit = html.split("__NEXT_DATA__")[1] || "";
  const jsonStart = markerSplit.indexOf(">");
  const jsonEnd = markerSplit.indexOf("</script>");
  if (jsonStart === -1 || jsonEnd === -1) return null;

  const parsed = JSON.parse(markerSplit.slice(jsonStart + 1, jsonEnd));
  const entity = parsed?.props?.pageProps?.state?.data?.entity;
  const trackList: any[] = Array.isArray(entity?.trackList) ? entity.trackList : [];
  if (trackList.length === 0) return null;

  const albumName: string | undefined = entity?.name || undefined;
  const coverUrl: string | null =
    entity?.visualIdentity?.image?.[0]?.url || entity?.coverArt?.sources?.[0]?.url || null;
  const primaryNode = getOrderedConnectedNodes(client)[0];
  const nodeId: string | null = primaryNode?.id ?? null;

  const tracks: any[] = [];
  for (const item of trackList) {
    if (!item?.title) continue;
    const rawUri = String(item.uri || "");
    const trackIdMatch = /^spotify:track:([a-zA-Z0-9]+)$/.exec(rawUri);
    const uri = trackIdMatch?.[1]
      ? `https://open.spotify.com/track/${trackIdMatch[1]}`
      : rawUri || undefined;

    const unresolved = utils.buildUnresolvedTrack(
      {
        title: String(item.title),
        author: String(item.subtitle || "Unknown"),
        duration: Number(item.duration || 0),
        uri,
        artworkUrl: coverUrl || undefined,
        sourceName: "spotify",
      },
      requester,
    );
    const normalized = normalizeTrack(unresolved, requester);
    normalized.sourceName = "spotify";
    normalized.sourceInfo = SOURCE_INFO.spotify || SOURCE_INFO.http;
    normalized.searchNodeId = nodeId;
    tracks.push(normalized);
  }

  if (tracks.length === 0) return null;
  console.log(`   Found ${tracks.length} album track(s) via Spotify embed (${albumName || albumId})`);
  return {
    data: tracks,
    loadType: "playlist",
    nodeId,
    playlistName: albumName,
  };
}

// obtains and caches a spotify client-credentials token using SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET
async function getSpotifyAppToken(): Promise<string | null> {
  if (cachedSpotifyToken && Date.now() < cachedSpotifyToken.expiresAt) {
    return cachedSpotifyToken.token;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return null;
  }

  const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const resp = await axios.post(
    "https://accounts.spotify.com/api/token",
    "grant_type=client_credentials",
    {
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      timeout: 8000,
    },
  );

  const token = resp.data?.access_token;
  const expiresIn = Number(resp.data?.expires_in || 3600);
  if (!token) return null;

  cachedSpotifyToken = {
    token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };
  return token;
}

// fetches up to MAX_SPOTIFY_PLAYLIST_TRACKS directly from spotify web api so remote lavalink 600-track caps are bypassed
async function loadFullSpotifyPlaylist(
  client: any,
  playlistId: string,
  requester: any,
): Promise<{ data: any[]; loadType: string; nodeId: string | null; playlistName?: string } | null> {
  const token = await getSpotifyAppToken();
  if (!token) return null;

  const utils = client?.lavalink?.utils;
  if (typeof utils?.buildUnresolvedTrack !== "function") {
    return null;
  }

  const headers = { Authorization: `Bearer ${token}` };
  const firstPage = await axios.get(`https://api.spotify.com/v1/playlists/${playlistId}`, {
    headers,
    params: {
      limit: 100,
      offset: 0,
      fields: "name,tracks(total,items(track(name,duration_ms,uri,is_local,external_urls(spotify),external_ids(isrc),artists(name),album(images(url)))))",
    },
    timeout: 10000,
  });

  const playlistName: string | undefined = firstPage.data?.name || undefined;
  const total: number = Math.min(Number(firstPage.data?.tracks?.total || 0), MAX_SPOTIFY_PLAYLIST_TRACKS);
  const allItems: any[] = Array.isArray(firstPage.data?.tracks?.items) ? [...firstPage.data.tracks.items] : [];

  if (total > 100) {
    const offsets: number[] = [];
    for (let offset = 100; offset < total; offset += 100) {
      offsets.push(offset);
    }

    // fetch remaining pages in small concurrent batches to stay fast without rate-limiting spotify
    const CONCURRENCY = 5;
    for (let i = 0; i < offsets.length; i += CONCURRENCY) {
      const batch = offsets.slice(i, i + CONCURRENCY);
      const responses = await Promise.all(
        batch.map((offset) =>
          axios.get(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, {
            headers,
            params: {
              limit: 100,
              offset,
              fields: "items(track(name,duration_ms,uri,is_local,external_urls(spotify),external_ids(isrc),artists(name),album(images(url))))",
            },
            timeout: 10000,
          }),
        ),
      );
      for (const res of responses) {
        if (Array.isArray(res.data?.items)) {
          allItems.push(...res.data.items);
        }
      }
    }
  }

  const primaryNode = getOrderedConnectedNodes(client)[0];
  const nodeId: string | null = primaryNode?.id ?? null;

  const tracks: any[] = [];
  for (const item of allItems) {
    const t = item?.track;
    if (!t || t.is_local || !t.name) continue;
    const author = Array.isArray(t.artists) && t.artists.length > 0
      ? t.artists.map((a: any) => a?.name).filter(Boolean).join(", ")
      : "Unknown";
    const uri = t.external_urls?.spotify || t.uri || undefined;
    const artworkUrl = Array.isArray(t.album?.images) && t.album.images.length > 0
      ? t.album.images[0]?.url || null
      : null;
    const isrc = t.external_ids?.isrc || undefined;

    const unresolved = utils.buildUnresolvedTrack(
      {
        title: t.name,
        author,
        duration: Number(t.duration_ms || 0),
        uri,
        artworkUrl,
        sourceName: "spotify",
        isrc,
      },
      requester,
    );
    const normalized = normalizeTrack(unresolved, requester);
    normalized.sourceName = "spotify";
    normalized.sourceInfo = SOURCE_INFO.spotify || SOURCE_INFO.http;
    normalized.searchNodeId = nodeId;
    tracks.push(normalized);
  }

  if (tracks.length === 0) return null;
  // reverse so recently added tracks (end of spotify playlist) play and display first
  tracks.reverse();
  console.log(`   Found ${tracks.length} track(s) directly via Spotify Web API (${playlistName || playlistId})`);
  return {
    data: tracks,
    loadType: "playlist",
    nodeId,
    playlistName,
  };
}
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
    // load full spotify playlists (up to 5,000 tracks) via spotify web api before falling back to lavalink nodes
    const spotifyPlaylistId = extractSpotifyPlaylistId(String(query));
    if (spotifyPlaylistId !== null) {
      try {
        const spotifyResult = await loadFullSpotifyPlaylist(client, spotifyPlaylistId, requester);
        if (spotifyResult !== null && spotifyResult.data.length > 0) {
          return spotifyResult;
        }
      } catch (spotifyErr: any) {
        console.warn(`   ⚠️ Direct Spotify API playlist load failed (${spotifyErr?.message ?? spotifyErr}); falling back to Lavalink`);
      }
    }

    // load spotify albums via embed metadata (works without premium and preserves 1..N track order)
    const spotifyAlbumId = extractSpotifyAlbumId(String(query));
    if (spotifyAlbumId !== null) {
      try {
        const albumResult = await loadSpotifyAlbumFromEmbed(client, spotifyAlbumId, requester);
        if (albumResult !== null && albumResult.data.length > 0) {
          return albumResult;
        }
      } catch (albumErr: any) {
        console.warn(`   ⚠️ Spotify embed album load failed (${albumErr?.message ?? albumErr}); falling back to Lavalink`);
      }
    }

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

    // spotify playlists are stored oldest-first; reverse so recently added tracks come first
    if (spotifyPlaylistId !== null && normalizedTracks.length > 1) {
      normalizedTracks.reverse();
    }

    return {
      data: normalizedTracks,
      loadType: result.loadType || 'search',
      nodeId,
      playlistName: result.playlist?.name || result.playlistInfo?.name || undefined,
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
      playlistName: result.playlist?.name || result.playlistInfo?.name || undefined,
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