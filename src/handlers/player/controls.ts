// @ts-nocheck
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { createPlayer, getPlayer } from "./manager";
import { createControlButtons, createSearchEmbed, createTrackAddedEmbed, createQueueEmbed } from "./embeds";
import { getRedisClient } from "../../utils/redisClient";
import { registerButtonPrefix, savePersistentButton } from "../buttonHandler";
import { logger } from "../../utils/logger";
// Store active collectors
const activeCollectors = new Map();
const searchCollectors = new Map();
function cleanupCollector(guildId: any) {
  if (activeCollectors.has(guildId)) {
    try {
      (activeCollectors.get(guildId) as any).stop();
    } catch (error: any) {}
    activeCollectors.delete(guildId);
  }
}
function cleanupSearchCollector(userId: any) {
  if (searchCollectors.has(userId)) {
    try {
      (searchCollectors.get(userId) as any).stop();
    } catch (error: any) {}
    searchCollectors.delete(userId);
  }
}

/**
 * Play a track - adds to queue and starts if not playing
 * FIXED: Passes the track with encoded property correctly
 */
async function playTrack(player: any, track: any) {
  console.log(`\n▶️ PLAY TRACK requested: ${track.title}`);
  console.log(`   Current track: ${player.queue.current?.title || player.queue.current?.info?.title || 'None'}`);
  console.log(`   Queue length: ${player.queue.tracks.length}`);
  try {
    // re-hydrate deserialized or unresolved tracks so lavalink-client can resolve them on playback
    let playableTrack = track;
    if (
      !track?.encoded &&
      typeof track?.resolve !== 'function' &&
      player?.LavalinkManager?.utils?.buildUnresolvedTrack
    ) {
      playableTrack = player.LavalinkManager.utils.buildUnresolvedTrack(
        {
          title: track.title || track.info?.title || 'Unknown',
          author: track.author || track.info?.author || 'Unknown',
          duration: track.duration || track.info?.length || track.info?.duration || 0,
          uri: track.uri || track.info?.uri,
          artworkUrl: track.artworkUrl || track.info?.artworkUrl,
          sourceName: track.sourceName || track.info?.sourceName || 'spotify',
          isrc: track.isrc || track.info?.isrc,
        },
        track.requester,
      );
      playableTrack.title = track.title || track.info?.title || 'Unknown';
      playableTrack.author = track.author || track.info?.author || 'Unknown';
      playableTrack.duration = track.duration || track.info?.length || track.info?.duration || 0;
      playableTrack.uri = track.uri || track.info?.uri;
      playableTrack.artworkUrl = track.artworkUrl || track.info?.artworkUrl || null;
      playableTrack.sourceName = track.sourceName || track.info?.sourceName || 'spotify';
      playableTrack.sourceInfo = track.sourceInfo;
    }

    // Add track to queue - lavalink-client needs the encoded property or an UnresolvedTrack
    player.queue.add(playableTrack);
    console.log(`   Queue after add: ${player.queue.tracks.length}`);

    // If nothing is currently playing, start immediately
    if (!player.playing && !player.paused) {
      console.log(`   ✅ No track playing, starting immediately`);
      await player.play();
      return true;
    } else {
      console.log(`   📋 Track added to queue`);
      return false;
    }
  } catch (error: any) {
    console.error('❌ Failed to play track:', error.message);
    throw error;
  }
}

/**
 * Skip to next track
 */
async function skipTrack(player: any, interaction: any) {
  console.log(`\n⏭️ SKIP requested for guild ${player.guildId}`);
  try {
    const hasNextTrack = player.queue.tracks.length > 0;
    if (!hasNextTrack) {
      console.log(`   ❌ No tracks in queue to skip to`);
      // Still stop current track
      await player.stopPlaying();
      return await interaction.followUp({
        content: 'No more tracks in queue. Stopping playback.',
        flags: 64
      });
    }
    player.skipInProgress = true;
    cleanupCollector(player.guildId);
    await player.skip();
    console.log(`   ✅ Successfully skipped track`);
    await interaction.followUp({
      content: `⏭️ Skipped to next track!`,
      flags: 64
    });
  } catch (error: any) {
    console.error('❌ Skip track error:', error.message);
    player.skipInProgress = false;
    await interaction.followUp({
      content: 'Failed to skip track! Please try again.',
      flags: 64
    }).catch(() => {});
  }
}

/**
 * Stop music and clear queue
 */
async function stopMusic(player: any, interaction: any, message: any) {
  console.log(`\n⏹️ STOP requested for guild ${player.guildId}`);
  try {
    const queueSize = player.queue.tracks.length;
    console.log(`   Clearing queue (${queueSize} tracks)`);
    player.queue.tracks.splice(0, queueSize); // Clear all tracks

    cleanupCollector(player.guildId);
    await player.stopPlaying();
    const disabledControlButtons = createControlButtons(player, true);
    await interaction.editReply({
      components: disabledControlButtons
    });
    await interaction.followUp({
      content: 'Music stopped and queue cleared!',
      flags: 64 // ephemeral
    });
    console.log(`   ✅ Music stopped and queue cleared`);
  } catch (error: any) {
    console.error('❌ Stop music error:', error.message);
  }
}

/**
 * Toggle loop mode
 */
async function toggleLoop(player: any, interaction: any, message: any) {
  try {
    const modes = ['off', 'track', 'queue'];
    const currentIndex = modes.indexOf(player.loop);
    const nextMode = modes[(currentIndex + 1) % modes.length];
    player.loop = nextMode;

    // Set lavalink-client repeat mode
    if (nextMode === 'off') {
      player.setRepeatMode('off');
    } else if (nextMode === 'track') {
      player.setRepeatMode('track');
    } else if (nextMode === 'queue') {
      player.setRepeatMode('queue');
    }
    console.log(`\n🔁 Loop mode changed to: ${nextMode}`);
    const newControlButtons = createControlButtons(player);
    await interaction.editReply({
      components: newControlButtons
    });
    await interaction.followUp({
      content: `Loop mode: **${nextMode.toUpperCase()}**`,
      ephemeral: true
    });
  } catch (error: any) {
    console.error('❌ Toggle loop error:', error.message);
  }
}

/**
 * Show queue
 */
async function showQueue(player: any, interaction: any) {
  console.log(`\n📋 Queue requested for guild ${player.guildId}`);
  try {
    if (player.queue.tracks.length === 0) {
      return await interaction.followUp({
        content: 'Queue is empty!',
        flags: 64
      });
    }
    const queueEmbed = createQueueEmbed(player);
    await interaction.followUp({
      embeds: [queueEmbed],
      flags: 64
    });
    console.log(`   Displayed ${Math.min(10, player.queue.tracks.length)} of ${player.queue.tracks.length} tracks`);
  } catch (error: any) {
    console.error('❌ Show queue error:', error.message);
  }
}

/**
 * Clear queue
 */
function clearQueue(player: any) {
  if (!player) return false;
  const queueLength = player.queue.tracks.length;
  player.queue.tracks.splice(0, queueLength); // Clear all tracks
  console.log(`🗑️ Cleared queue (${queueLength} tracks removed)`);
  return queueLength;
}

/**
 * Handle component interactions
 */
async function handleComponentInteraction(interaction: any, player: any, message: any, client: any) {
  try { await interaction.deferUpdate(); } catch (e) {}
  
  // Fetch fresh player to avoid stale state in closures
  const freshPlayer = getPlayer(client, interaction.guild.id);
  if (!freshPlayer) {
    return await interaction.followUp({
      content: '❌ Player session expired or not found.',
      flags: 64
    });
  }
  const member = interaction.guild.members.cache.get(interaction.user.id) as any;
  const memberVoice = member?.voice?.channelId;
  const botVoice = interaction.guild.members.me?.voice?.channelId;
  if (memberVoice !== botVoice) {
    return await interaction.followUp({
      content: 'You need to be in the same voice channel as me to use controls!',
      flags: 64
    });
  }

  // Handle Dropdowns
  if (interaction.isStringSelectMenu()) {
    if (interaction.customId === 'music_filter') {
      const filter = interaction.values[0];
      const fm = freshPlayer.filterManager;
      switch (filter) {
        case 'clear': await fm.resetFilters(); break;
        case 'nightcore': await fm.toggleNightcore(); break;
        case 'vaporwave': await fm.toggleVaporwave(); break;
        case 'karaoke': await fm.toggleKaraoke(); break;
        case 'rotation': await fm.toggleRotation(); break;
        case 'tremolo': await fm.toggleTremolo(); break;
        case 'vibrato': await fm.toggleVibrato(); break;
        case 'lowpass': await fm.toggleLowPass(); break;
      }
      const updatedButtons = createControlButtons(freshPlayer);
      await interaction.editReply({ components: updatedButtons });
      await interaction.followUp({ content: `Applied filter: **${filter}**`, flags: 64 });
    }
    return;
  }

  if (!interaction.isButton()) return;

  switch (interaction.customId) {
    case 'music_pause_resume':
      const wasPaused = freshPlayer.paused;
      if (wasPaused) {
        await freshPlayer.resume();
      } else {
        await freshPlayer.pause();
      }
      console.log(`   ${wasPaused ? 'Resumed' : 'Paused'} playback`);
      const newControlButtons = createControlButtons(freshPlayer);
      await interaction.editReply({
        components: newControlButtons
      });
      break;
    case 'music_skip':
      await skipTrack(freshPlayer, interaction);
      break;
    case 'music_stop':
      await stopMusic(freshPlayer, interaction, message);
      break;
    case 'music_loop':
      await toggleLoop(freshPlayer, interaction, message);
      break;
    case 'music_queue':
      await showQueue(freshPlayer, interaction);
      break;
    case 'music_playlist': {
      const playlistSid = freshPlayer.get('playlistSessionId');
      if (!playlistSid) {
        await interaction.followUp({
          content: 'This session was not started from a playlist.',
          flags: MessageFlags.Ephemeral,
        });
        break;
      }
      const session = await loadMusicSearchSession(String(playlistSid));
      if (session === null) {
        await interaction.followUp({
          content: 'The playlist browser session has expired.',
          flags: MessageFlags.Ephemeral,
        });
        break;
      }
      // create a fresh interactive session for the user clicking Playlist on Now Playing
      const freshSession: MusicSearchSession = {
        ...session,
        sessionId: `${interaction.user.id.slice(-6)}_${String(Date.now()).slice(-6)}`,
        userId: interaction.user.id,
        page: 0,
        expiresAt: Date.now() + SEARCH_SESSION_TTL_SECONDS * 1000,
      };
      const payload = await buildMusicSearchPagePayload(freshSession, interaction.user);
      await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
      break;
    }
    case 'music_autoplay':
      const isAutoplay = freshPlayer.get("autoplay");
      freshPlayer.set("autoplay", !isAutoplay);
      const updatedButtons = createControlButtons(freshPlayer);
      await interaction.editReply({
        components: updatedButtons
      });
      await interaction.followUp({
        content: `Autoplay is now **${!isAutoplay ? 'ON' : 'OFF'}**`,
        ephemeral: true
      });
      break;
    case 'music_shuffle':
      if (freshPlayer.queue.tracks.length > 1) {
        freshPlayer.queue.shuffle();
        await interaction.followUp({
          content: 'Queue shuffled!',
          flags: 64
        });
      } else {
        await interaction.followUp({
          content: 'Not enough tracks in queue to shuffle!',
          flags: 64
        });
      }
      break;
    case 'music_rewind':
      await freshPlayer.seek(Math.max(0, freshPlayer.position - 15000));
      await interaction.followUp({ content: 'Rewinded 15 seconds.', flags: 64 });
      break;
    case 'music_forward':
      await freshPlayer.seek(freshPlayer.position + 15000);
      await interaction.followUp({ content: 'Skipped forward 15 seconds.', flags: 64 });
      break;
    case 'music_lyrics':
      try {
        const lyrics = await freshPlayer.getLyrics();
        if (lyrics && lyrics.text) {
          await interaction.followUp({ content: `**Lyrics for ${freshPlayer.queue.current?.title || 'Current Track'}**\n\n${lyrics.text.substring(0, 1900)}`, flags: 64 });
        } else if (lyrics && lyrics.lines && lyrics.lines.length > 0) {
          const lines = lyrics.lines.map((l: any) => l.line).join('\n');
          await interaction.followUp({ content: `**Lyrics for ${freshPlayer.queue.current?.title || 'Current Track'}**\n\n${lines.substring(0, 1900)}`, flags: 64 });
        } else {
          await interaction.followUp({ content: 'No lyrics found for this track.', flags: 64 });
        }
      } catch (error: any) {
        await interaction.followUp({ content: 'Failed to fetch lyrics.', flags: 64 });
      }
      break;
  }
}

const MUSIC_SEARCH_PREFIX = 'music_search:';
const MUSIC_PAGE_MODAL_PREFIX = 'music_page_modal:';
const SEARCH_SESSION_TTL_SECONDS = 1800; // 30 minutes
const SEARCH_RESULTS_PER_PAGE = 5;

interface MusicSearchSession {
  sessionId: string;
  userId: string;
  guildId: string;
  query: string;
  page: number;
  tracks: any[];
  expiresAt: number;
}

const musicSearchMemorySessions = new Map<string, MusicSearchSession>();
let musicSearchRouterRegistered = false;

function musicSearchKey(sessionId: string): string {
  return `aero:music:search:${sessionId}`;
}

function serializeTrackForSession(track: any): any {
  return {
    encoded: track.encoded,
    title: track.title || track.info?.title || 'Unknown',
    author: track.author || track.info?.author || 'Unknown',
    duration: track.duration || track.info?.length || track.info?.duration || 0,
    uri: track.uri || track.info?.uri,
    artworkUrl: track.artworkUrl || track.info?.artworkUrl || null,
    sourceName: track.sourceName || track.info?.sourceName || 'unknown',
    isrc: track.isrc || track.info?.isrc || null,
    isSeekable: track.isSeekable ?? track.info?.isSeekable ?? true,
    isStream: track.isStream ?? track.info?.isStream ?? false,
    sourceInfo: track.sourceInfo,
  };
}

async function saveMusicSearchSession(session: MusicSearchSession): Promise<void> {
  musicSearchMemorySessions.set(session.sessionId, session);
  const redis = getRedisClient();
  if (redis.isAvailable()) {
    // persist asynchronously so large 2k-5k track playlists never block discord's 3s interaction window
    void (async () => {
      try {
        const payload = JSON.stringify({
          ...session,
          tracks: session.tracks.map(serializeTrackForSession),
        });
        await redis.set(musicSearchKey(session.sessionId), payload, SEARCH_SESSION_TTL_SECONDS);
      } catch (err: any) {
        logger.warn(`[MusicSearch] redis session save failed: ${err?.message ?? err}`);
      }
    })();
  }
}

async function loadMusicSearchSession(sessionId: string): Promise<MusicSearchSession | null> {
  const mem = musicSearchMemorySessions.get(sessionId);
  if (mem !== undefined && mem.expiresAt > Date.now()) {
    return mem;
  }

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(musicSearchKey(sessionId));
      if (raw !== null) {
        const parsed = JSON.parse(raw) as MusicSearchSession;
        if (parsed.expiresAt > Date.now()) {
          musicSearchMemorySessions.set(sessionId, parsed);
          return parsed;
        }
      }
    } catch (err: any) {
      logger.warn(`[MusicSearch] redis session load failed: ${err?.message ?? err}`);
    }
  }
  return null;
}

function formatTrackDuration(ms: number): string {
  if (!ms || ms <= 0) return 'Live';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins)}:${String(secs).padStart(2, '0')}`;
}

async function buildMusicSearchPagePayload(session: MusicSearchSession, requester: any) {
  const totalTracks = session.tracks.length;
  const totalPages = Math.max(1, Math.ceil(totalTracks / SEARCH_RESULTS_PER_PAGE));
  const safePage = Math.max(0, Math.min(session.page, totalPages - 1));
  session.page = safePage;

  const startIdx = safePage * SEARCH_RESULTS_PER_PAGE;
  const pageTracks = session.tracks.slice(startIdx, startIdx + SEARCH_RESULTS_PER_PAGE);

  const lines = pageTracks.map((t: any, i: number) => {
    const num = startIdx + i + 1;
    const title = String(t.title || t.info?.title || 'Unknown').slice(0, 70);
    const author = String(t.author || t.info?.author || 'Unknown').slice(0, 35);
    const dur = formatTrackDuration(t.duration || t.info?.length || 0);
    return `**${String(num)}.** ${title} - *${author}* \`[${dur}]\``;
  });

  const embed = new EmbedBuilder()
    .setTitle(`Search Results: ${String(session.query).slice(0, 80)}`)
    .setDescription(lines.join('\n') || 'No tracks on this page.')
    .setFooter({
      text: `Page ${String(safePage + 1)} / ${String(totalPages)} | ${String(totalTracks)} total tracks | Session ${session.sessionId}`,
    });

  if (requester?.displayAvatarURL) {
    embed.setAuthor({
      name: requester.tag || requester.username || 'Requester',
      iconURL: requester.displayAvatarURL(),
    });
  }

  const now = Date.now();
  const expiresAt = now + SEARCH_SESSION_TTL_SECONDS * 1000;
  session.expiresAt = expiresAt;
  await saveMusicSearchSession(session);

  // row 1: song selection buttons for the current page (adds to queue without clearing)
  const trackRow = new ActionRowBuilder<ButtonBuilder>();
  for (let i = 0; i < pageTracks.length; i += 1) {
    const absIdx = startIdx + i;
    const pickId = `${MUSIC_SEARCH_PREFIX}pick:${session.sessionId}:${String(absIdx)}`;
    await savePersistentButton({
      customId: pickId,
      type: 'music_search_pick',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, trackIndex: absIdx },
    });
    trackRow.addComponents(
      new ButtonBuilder()
        .setCustomId(pickId)
        .setLabel(`${String(absIdx + 1)}`)
        .setStyle(ButtonStyle.Primary),
    );
  }

  // row 2: pagination, modal page-jump, random pick, and close
  const prevId = `${MUSIC_SEARCH_PREFIX}prev:${session.sessionId}`;
  const gotoId = `${MUSIC_SEARCH_PREFIX}goto:${session.sessionId}`;
  const nextId = `${MUSIC_SEARCH_PREFIX}next:${session.sessionId}`;
  const randId = `${MUSIC_SEARCH_PREFIX}rand:${session.sessionId}`;
  const closeId = `${MUSIC_SEARCH_PREFIX}close:${session.sessionId}`;

  await Promise.all([
    savePersistentButton({
      customId: prevId,
      type: 'music_search_nav',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, action: 'prev' },
    }),
    savePersistentButton({
      customId: gotoId,
      type: 'music_search_nav',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, action: 'goto' },
    }),
    savePersistentButton({
      customId: nextId,
      type: 'music_search_nav',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, action: 'next' },
    }),
    savePersistentButton({
      customId: randId,
      type: 'music_search_nav',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, action: 'rand' },
    }),
    savePersistentButton({
      customId: closeId,
      type: 'music_search_nav',
      guildId: session.guildId,
      userId: session.userId,
      authorizedIds: [session.userId],
      createdAt: now,
      expiresAt,
      data: { sessionId: session.sessionId, action: 'close' },
    }),
  ]);

  const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(prevId)
      .setLabel('Prev')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(totalPages <= 1),
    new ButtonBuilder()
      .setCustomId(gotoId)
      .setLabel('Go to Page')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(totalPages <= 1),
    new ButtonBuilder()
      .setCustomId(nextId)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(totalPages <= 1),
    new ButtonBuilder()
      .setCustomId(randId)
      .setLabel('Random')
      .setStyle(ButtonStyle.Success)
      .setDisabled(totalTracks <= 1),
    new ButtonBuilder()
      .setCustomId(closeId)
      .setLabel('Close')
      .setStyle(ButtonStyle.Danger),
  );

  const components = pageTracks.length > 0 ? [trackRow, navRow] : [navRow];
  return { embeds: [embed], components };
}

async function queueTrackFromSearch(
  client: any,
  interaction: any,
  selectedTrack: any,
) {
  selectedTrack.requester = interaction.user;
  const member =
    interaction.guild?.members?.cache?.get(interaction.user.id) ??
    (await interaction.guild?.members?.fetch(interaction.user.id).catch(() => null));

  if (!member?.voice?.channelId) {
    await interaction.followUp({
      content: 'You need to be in a voice channel to queue songs.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  let player = getPlayer(client, interaction.guild.id);
  if (!player) {
    player = await createPlayer(
      client,
      interaction.guild.id,
      member.voice.channelId,
      interaction.channelId,
      selectedTrack.searchNodeId,
    );
  }

  const startedNow = await playTrack(player, selectedTrack);
  const title = selectedTrack.title || selectedTrack.info?.title || 'Unknown';
  await interaction.followUp({
    content: startedNow
      ? `Now playing **${title}**`
      : `Added **${title}** to the queue (position ${String(player.queue.tracks.length)}).`,
    flags: MessageFlags.Ephemeral,
  });
}

function ensureMusicSearchButtonRouter(): void {
  if (musicSearchRouterRegistered) return;
  musicSearchRouterRegistered = true;

  registerButtonPrefix(MUSIC_SEARCH_PREFIX, async (interaction: any) => {
    const rest = interaction.customId.slice(MUSIC_SEARCH_PREFIX.length);
    const parts = rest.split(':');
    const action = parts[0];
    const sessionId = parts[1] ?? '';

    const session = await loadMusicSearchSession(sessionId);
    if (session === null || session.expiresAt < Date.now()) {
      await interaction.reply({
        content: 'This music search session has expired. Run `/music play` again.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (session.userId !== interaction.user.id) {
      await interaction.reply({
        content: 'Only the user who ran this search can control it.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === 'goto') {
      const totalPages = Math.max(1, Math.ceil(session.tracks.length / SEARCH_RESULTS_PER_PAGE));
      const modal = new ModalBuilder()
        .setCustomId(`${MUSIC_PAGE_MODAL_PREFIX}${session.sessionId}`)
        .setTitle('Jump to Search Page');
      const pageInput = new TextInputBuilder()
        .setCustomId('page_number')
        .setLabel(`Enter page number (1 - ${String(totalPages)})`)
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setPlaceholder(String(session.page + 1))
        .setMaxLength(6);
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(pageInput));
      await interaction.showModal(modal);
      return;
    }

    await interaction.deferUpdate();

    if (action === 'close') {
      musicSearchMemorySessions.delete(session.sessionId);
      await interaction.editReply({
        embeds: [new EmbedBuilder().setDescription('Music search closed.')],
        components: [],
      });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(session.tracks.length / SEARCH_RESULTS_PER_PAGE));

    if (action === 'prev') {
      session.page = (session.page - 1 + totalPages) % totalPages;
      const payload = await buildMusicSearchPagePayload(session, interaction.user);
      await interaction.editReply(payload);
      return;
    }

    if (action === 'next') {
      session.page = (session.page + 1) % totalPages;
      const payload = await buildMusicSearchPagePayload(session, interaction.user);
      await interaction.editReply(payload);
      return;
    }

    if (action === 'rand') {
      const randIdx = Math.floor(Math.random() * session.tracks.length);
      const picked = session.tracks[randIdx];
      if (!picked) {
        await interaction.followUp({ content: 'No track available.', flags: MessageFlags.Ephemeral });
        return;
      }
      await queueTrackFromSearch(interaction.client, interaction, picked);
      return;
    }

    if (action === 'pick') {
      const absIdx = Number(parts[2]);
      const selectedTrack = session.tracks[absIdx];
      if (!selectedTrack) {
        await interaction.followUp({ content: 'Invalid track selection.', flags: MessageFlags.Ephemeral });
        return;
      }
      await queueTrackFromSearch(interaction.client, interaction, selectedTrack);
    }
  });
}

ensureMusicSearchButtonRouter();

// handles modal submission when user types a target page number in music search
async function handleMusicPageModal(interaction: any): Promise<void> {
  const sessionId = interaction.customId.slice(MUSIC_PAGE_MODAL_PREFIX.length);
  const session = await loadMusicSearchSession(sessionId);
  if (session === null || session.expiresAt < Date.now()) {
    await interaction.reply({
      content: 'This music search session has expired. Run `/music play` again.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (session.userId !== interaction.user.id) {
    await interaction.reply({
      content: 'Only the user who ran this search can jump pages.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const rawPage = interaction.fields.getTextInputValue('page_number').trim();
  const parsedPage = parseInt(rawPage, 10);
  const totalPages = Math.max(1, Math.ceil(session.tracks.length / SEARCH_RESULTS_PER_PAGE));

  if (!Number.isFinite(parsedPage) || parsedPage < 1 || parsedPage > totalPages) {
    await interaction.reply({
      content: `Please enter a valid page number between 1 and ${String(totalPages)}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  session.page = parsedPage - 1;
  const payload = await buildMusicSearchPagePayload(session, interaction.user);
  const canUpdateMessage =
    typeof interaction.isFromMessage === 'function'
      ? interaction.isFromMessage() && typeof interaction.update === 'function'
      : typeof interaction.update === 'function';

  if (canUpdateMessage) {
    try {
      await interaction.update(payload);
      return;
    } catch (err: any) {
      logger.warn(`[MusicSearch] modal update failed, falling back to ephemeral reply: ${err?.message ?? err}`);
    }
  }

  if (!interaction.replied && !interaction.deferred) {
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  } else {
    await interaction.editReply(payload);
  }
}

// saves a playlist session onto the player and redis so Now Playing embeds can re-open it anytime
async function createPlaylistSession(
  player: any,
  tracks: any[],
  title: string,
  requester: any,
): Promise<MusicSearchSession> {
  const sessionId = `${String(requester?.id || 'pl').slice(-6)}_${String(Date.now()).slice(-6)}`;
  const session: MusicSearchSession = {
    sessionId,
    userId: requester?.id || 'unknown',
    guildId: player.guildId,
    query: title,
    page: 0,
    tracks,
    expiresAt: Date.now() + SEARCH_SESSION_TTL_SECONDS * 1000,
  };
  await saveMusicSearchSession(session);
  player.set('playlistSessionId', sessionId);
  player.set('playlistTitle', title);
  return session;
}

/**
 * Display all search/playlist results in a Redis-backed paginated browser with page-jump modal
 */
async function displaySearchResults(client: any, interaction: any, tracks: any, query: any, requester: any, sendNowPlayingEmbed: any) {
  console.log(`\n🔍 Displaying ${tracks.length} search results for: "${query}"`);
  try {
    cleanupSearchCollector(interaction.user.id);
    const sessionId = `${interaction.user.id.slice(-6)}_${String(Date.now()).slice(-6)}`;
    const session: MusicSearchSession = {
      sessionId,
      userId: interaction.user.id,
      guildId: interaction.guildId ?? 'dm',
      query: String(query),
      page: 0,
      tracks,
      expiresAt: Date.now() + SEARCH_SESSION_TTL_SECONDS * 1000,
    };
    const payload = await buildMusicSearchPagePayload(session, requester);
    await interaction.editReply(payload);
  } catch (error: any) {
    console.error('❌ Failed to display search results:', error.message);
    throw error;
  }
}
export { playTrack, skipTrack, stopMusic, toggleLoop, showQueue, clearQueue, handleComponentInteraction, displaySearchResults, createPlaylistSession, buildMusicSearchPagePayload, handleMusicPageModal, cleanupCollector, cleanupSearchCollector, activeCollectors, searchCollectors };
export default {
  playTrack,
  skipTrack,
  stopMusic,
  toggleLoop,
  showQueue,
  clearQueue,
  handleComponentInteraction,
  displaySearchResults,
  createPlaylistSession,
  buildMusicSearchPagePayload,
  handleMusicPageModal,
  cleanupCollector,
  cleanupSearchCollector,
  activeCollectors,
  searchCollectors
};