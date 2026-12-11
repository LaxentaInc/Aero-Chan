import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ActivityType,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  Collection,
  EmbedBuilder,
  Guild,
  Message,
  PermissionFlagsBits,
} from 'discord.js';
import { Collection as MongoCollection, MongoClient } from 'mongodb';
import prefixHelpCmd from '../src/commands/prefix/general/help';
import prefixInfoCmd from '../src/commands/prefix/general/info';
import prefixInviteCmd from '../src/commands/prefix/general/invite';
import slashAboutCmd from '../src/commands/slash/General/about';
import slashHelpCmd from '../src/commands/slash/General/help';
import slashWebsiteCmd from '../src/commands/slash/General/website';
import slashInviteCmd from '../src/commands/slash/Others/invite';
import slashConvertCmd from '../src/commands/slash/utility/convert';
import guildCreateEvent from '../src/events/guildCreate';
import { stopButtonHandler } from '../src/handlers/buttonHandler';
import { setMockClient } from '../src/utils/CloudDB';
import { assertPlainEmbed } from '../src/utils/plainEmbed';
import { IRedisClient, setRedisClientForTesting } from '../src/utils/redisClient';
import { updateBotStatus } from '../src/utils/status';

const MIGRATION_URL =
  'https://discord.com/oauth2/authorize?client_id=1467464381771288766&permissions=8866461766385143&integration_type=0&scope=bot';

interface SentPayload {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: unknown[];
  files?: unknown[];
  flags?: number;
}

function serializeEmbed(embed: EmbedBuilder): string {
  return JSON.stringify(embed.toJSON());
}

function assertCleanBotInfoEmbed(embed: EmbedBuilder, label: string): void {
  assert.equal(assertPlainEmbed(embed), true, `${label}: embed must be plain (no color/emojis)`);
  const serialized = serializeEmbed(embed).toLowerCase();
  assert.equal(serialized.includes('upgrade to premium'), false, `${label}: stale premium text`);
  assert.equal(serialized.includes('aero premium'), false, `${label}: stale aero premium text`);
  assert.equal(serialized.includes('laxenta.com'), false, `${label}: stale laxenta.com URL`);
  assert.equal(serialized.includes('/anti-raid'), false, `${label}: stale /anti-raid typo`);
}

function createNoopRedis(): IRedisClient {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return await Promise.resolve(store.get(key) ?? null);
    },
    async set(key: string, value: string): Promise<boolean> {
      store.set(key, value);
      return await Promise.resolve(true);
    },
    async del(key: string): Promise<boolean> {
      store.delete(key);
      return await Promise.resolve(true);
    },
    async mget(keys: string[]): Promise<(string | null)[]> {
      return await Promise.resolve(keys.map((k) => store.get(k) ?? null));
    },
    async incr(): Promise<number | null> {
      return await Promise.resolve(1);
    },
    async scanKeys(): Promise<string[]> {
      return await Promise.resolve([]);
    },
    async ping(): Promise<boolean> {
      return await Promise.resolve(true);
    },
    isAvailable(): boolean {
      return true;
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  };
}

function createNoopMongo(): MongoClient {
  const fakeCol = {
    async findOne(): Promise<null> {
      return await Promise.resolve(null);
    },
    async updateOne(): Promise<{ acknowledged: boolean }> {
      return await Promise.resolve({ acknowledged: true });
    },
  } as unknown as MongoCollection;

  return {
    db() {
      return {
        collection() {
          return fakeCol;
        },
      };
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  } as unknown as MongoClient;
}

function createMockBotClient(): Client {
  const guildMap = new Collection<string, { memberCount: number }>([
    ['g-1', { memberCount: 42 }],
    ['g-2', { memberCount: 58 }],
  ]);

  return {
    uptime: 123_456_000,
    guilds: { cache: guildMap },
    user: {
      id: '111222333444555666',
      username: 'Aero',
      createdAt: new Date('2024-01-01T00:00:00Z'),
      displayAvatarURL: (): string => 'https://cdn.discordapp.com/embed/avatars/0.png',
      setPresence: (): void => undefined,
    },
  } as unknown as Client;
}

function createMockTextMessage(client: Client): {
  message: Message;
  sent: SentPayload[];
} {
  const sent: SentPayload[] = [];
  const sentMsg = {
    id: 'sent-help-msg',
    createMessageComponentCollector: () => ({
      on: (): void => undefined,
    }),
    async edit(): Promise<void> {
      await Promise.resolve();
    },
  };

  const raw = {
    id: 'msg-info-1',
    author: { id: 'user-1', username: 'oliver' },
    client,
    channel: {
      isTextBased: (): boolean => true,
      isDMBased: (): boolean => false,
      async send(payload: SentPayload | string): Promise<typeof sentMsg> {
        sent.push(typeof payload === 'string' ? { content: payload } : payload);
        return await Promise.resolve(sentMsg);
      },
    },
    async reply(payload: SentPayload | string): Promise<typeof sentMsg> {
      sent.push(typeof payload === 'string' ? { content: payload } : payload);
      return await Promise.resolve(sentMsg);
    },
  };

  return { message: raw as unknown as Message, sent };
}

function createMockSlashInteraction(
  client: Client,
  options?: {
    inGuild?: boolean;
    attachment?: { name: string; size: number; url: string; contentType: string } | null;
  },
): {
  interaction: ChatInputCommandInteraction;
  replies: SentPayload[];
} {
  const replies: SentPayload[] = [];
  const replyMsg = {
    id: 'slash-reply-msg',
    createMessageComponentCollector: () => ({
      on: (): void => undefined,
    }),
    async edit(): Promise<void> {
      await Promise.resolve();
    },
  };

  const raw = {
    id: 'slash-info-1',
    deferred: false,
    replied: false,
    client,
    guild: options?.inGuild === false ? null : { id: 'g-1', name: 'Test Guild' },
    user: {
      id: 'user-1',
      displayAvatarURL: (): string => 'https://cdn.discordapp.com/embed/avatars/0.png',
    },
    options: {
      getAttachment: (): { name: string; size: number; url: string; contentType: string } | null =>
        options?.attachment ?? null,
    },
    async reply(payload: SentPayload | string): Promise<void> {
      raw.replied = true;
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
    async editReply(payload: SentPayload | string): Promise<void> {
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
    async fetchReply(): Promise<typeof replyMsg> {
      return await Promise.resolve(replyMsg);
    },
  };

  return { interaction: raw as unknown as ChatInputCommandInteraction, replies };
}

void describe('Milestone 2 & R6/R7: Plain Embeds, Bot Info, Status, and GuildCreate', () => {
  afterEach(() => {
    setRedisClientForTesting(null);
    setMockClient(null);
    stopButtonHandler();
  });

  void it('prefix info, invite, and help commands render plain embeds with colorwall.xyz and migration notice', async () => {
    const client = createMockBotClient();

    // !info
    const infoMock = createMockTextMessage(client);
    await prefixInfoCmd.execute(infoMock.message);
    const infoEmbed = infoMock.sent[0]?.embeds?.[0];
    assert.notEqual(infoEmbed, undefined);
    if (infoEmbed !== undefined) {
      assertCleanBotInfoEmbed(infoEmbed, '!info');
      const text = serializeEmbed(infoEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
      assert.equal(text.includes('no website'), true);
      assert.equal(text.includes('1,000 servers'), true);
      assert.equal(text.includes(MIGRATION_URL), true);
    }

    // !invite
    const inviteMock = createMockTextMessage(client);
    await prefixInviteCmd.execute(inviteMock.message);
    const inviteEmbed = inviteMock.sent[0]?.embeds?.[0];
    assert.notEqual(inviteEmbed, undefined);
    if (inviteEmbed !== undefined) {
      assertCleanBotInfoEmbed(inviteEmbed, '!invite');
      const text = serializeEmbed(inviteEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
      assert.equal(text.includes('1,000 servers'), true);
      assert.equal(text.includes(MIGRATION_URL), true);
    }

    // !help
    const helpMock = createMockTextMessage(client);
    await prefixHelpCmd.execute(helpMock.message);
    const helpEmbed = helpMock.sent[0]?.embeds?.[0];
    assert.notEqual(helpEmbed, undefined);
    if (helpEmbed !== undefined) {
      assertCleanBotInfoEmbed(helpEmbed, '!help');
      const text = serializeEmbed(helpEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
    }
  });

  void it('slash about, help, website, invite, and convert commands render plain embeds without stale premium/website claims', async () => {
    const client = createMockBotClient();

    // /info (about.ts)
    const aboutMock = createMockSlashInteraction(client);
    await slashAboutCmd.execute(aboutMock.interaction);
    const aboutEmbed = aboutMock.replies[0]?.embeds?.[0];
    assert.notEqual(aboutEmbed, undefined);
    if (aboutEmbed !== undefined) {
      assertCleanBotInfoEmbed(aboutEmbed, '/info');
      const text = serializeEmbed(aboutEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
      assert.equal(text.includes('no website'), true);
      assert.equal(text.includes('1,000 servers'), true);
      assert.equal(text.includes(MIGRATION_URL), true);
    }

    // /colorwall (website.ts)
    const websiteMock = createMockSlashInteraction(client);
    await slashWebsiteCmd.execute(websiteMock.interaction);
    const websiteEmbed = websiteMock.replies[0]?.embeds?.[0];
    assert.notEqual(websiteEmbed, undefined);
    if (websiteEmbed !== undefined) {
      assertCleanBotInfoEmbed(websiteEmbed, '/colorwall');
      const text = serializeEmbed(websiteEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
      assert.equal(text.includes('no website'), true);
    }

    // /invite
    const slashInviteMock = createMockSlashInteraction(client);
    await slashInviteCmd.execute(slashInviteMock.interaction);
    const slashInviteEmbed = slashInviteMock.replies[0]?.embeds?.[0];
    assert.notEqual(slashInviteEmbed, undefined);
    if (slashInviteEmbed !== undefined) {
      assertCleanBotInfoEmbed(slashInviteEmbed, '/invite');
      const text = serializeEmbed(slashInviteEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
      assert.equal(text.includes('1,000 servers'), true);
      assert.equal(text.includes(MIGRATION_URL), true);
    }

    // /help
    const slashHelpMock = createMockSlashInteraction(client);
    await slashHelpCmd.execute(slashHelpMock.interaction);
    const slashHelpEmbed = slashHelpMock.replies[0]?.embeds?.[0];
    assert.notEqual(slashHelpEmbed, undefined);
    if (slashHelpEmbed !== undefined) {
      assertCleanBotInfoEmbed(slashHelpEmbed, '/help');
      const text = serializeEmbed(slashHelpEmbed);
      assert.equal(text.includes('colorwall.xyz'), true);
    }

    // /convert (valid file + >25mb file)
    const convertValidMock = createMockSlashInteraction(client, {
      attachment: {
        name: 'sample.png',
        size: 1024,
        url: 'https://cdn.discordapp.com/attachments/1/2/sample.png',
        contentType: 'image/png',
      },
    });
    await slashConvertCmd.execute(convertValidMock.interaction);
    const convertEmbed = convertValidMock.replies[0]?.embeds?.[0];
    assert.notEqual(convertEmbed, undefined);
    if (convertEmbed !== undefined) {
      assertCleanBotInfoEmbed(convertEmbed, '/convert valid');
    }

    const convertOversizedMock = createMockSlashInteraction(client, {
      attachment: {
        name: 'large.mp4',
        size: 26 * 1024 * 1024,
        url: 'https://cdn.discordapp.com/attachments/1/2/large.mp4',
        contentType: 'video/mp4',
      },
    });
    await slashConvertCmd.execute(convertOversizedMock.interaction);
    const oversizedEmbed = convertOversizedMock.replies[0]?.embeds?.[0];
    assert.notEqual(oversizedEmbed, undefined);
    if (oversizedEmbed !== undefined) {
      assertCleanBotInfoEmbed(oversizedEmbed, '/convert oversized');
      assert.equal(serializeEmbed(oversizedEmbed).includes('25 MB'), true);
    }
  });

  void it('status.ts updates presence cleanly and contains colorwall.xyz + /help | /antiraid without typos', () => {
    const presences: { name: string; type: ActivityType }[] = [];
    const client = {
      guilds: { cache: new Collection<string, { memberCount: number }>([['g1', { memberCount: 10 }]]) },
      user: {
        setPresence: (payload: { activities: { name: string; type: ActivityType }[] }): void => {
          presences.push(...payload.activities);
        },
      },
    } as unknown as Client;

    const cleanup = updateBotStatus(client, { players: { size: 2 } });
    try {
      assert.equal(presences.length, 1);
      assert.equal(presences[0]?.name.includes('Players Live'), true);
    } finally {
      cleanup();
    }

    const statusSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/utils/status.ts'),
      'utf8',
    );
    assert.equal(statusSrc.includes('colorwall.xyz'), true);
    assert.equal(statusSrc.includes('/help | /antiraid'), true);
    assert.equal(statusSrc.includes('/anti-raid'), false);
    assert.equal(statusSrc.includes('www.colorwall.xyz'), false);
    assert.equal(statusSrc.includes('laxenta.com'), false);
  });

  void it('guildCreate sends plain migration embed via systemChannel or fallback channel and guards null guild.members.me', async () => {
    setRedisClientForTesting(createNoopRedis());
    setMockClient(createNoopMongo());
    const client = createMockBotClient();

    // 1. systemChannel writable -> sends welcome + migration embed
    const systemSent: SentPayload[] = [];
    const systemGuild = {
      id: 'guild-join-1',
      name: 'Join Guild 1',
      members: {
        me: {
          displayAvatarURL: (): string => 'https://cdn.discordapp.com/embed/avatars/0.png',
        },
      },
      systemChannel: {
        id: 'sys-chan-1',
        type: ChannelType.GuildText,
        permissionsFor: () => ({
          has: (): boolean => true,
        }),
        async send(payload: SentPayload): Promise<void> {
          systemSent.push(payload);
          await Promise.resolve();
        },
      },
      channels: {
        cache: new Collection<string, unknown>(),
      },
    } as unknown as Guild;

    await guildCreateEvent.execute(systemGuild, client);
    assert.equal(systemSent.length, 1);
    const welcomeEmbed = systemSent[0]?.embeds?.[0];
    assert.notEqual(welcomeEmbed, undefined);
    if (welcomeEmbed !== undefined) {
      assertCleanBotInfoEmbed(welcomeEmbed, 'guildCreate systemChannel');
      const serialized = serializeEmbed(welcomeEmbed);
      assert.equal(serialized.includes(MIGRATION_URL), true);
      assert.equal(serialized.includes('1,000 servers'), true);
      assert.equal(serialized.includes('colorwall.xyz'), true);
      assert.equal(serialized.includes('no website'), true);
    }

    // 2. systemChannel lacks SendMessages -> falls back to writable cache channel
    const fallbackSent: SentPayload[] = [];
    const fallbackChannel = {
      id: 'fallback-chan-1',
      type: ChannelType.GuildText,
      permissionsFor: () => ({
        has: (): boolean => true,
      }),
      async send(payload: SentPayload): Promise<void> {
        fallbackSent.push(payload);
        await Promise.resolve();
      },
    };
    const blockedSystemChannel = {
      id: 'blocked-sys',
      type: ChannelType.GuildText,
      permissionsFor: () => ({
        has: (bit: bigint): boolean => bit !== PermissionFlagsBits.SendMessages,
      }),
      async send(): Promise<void> {
        throw new Error('should not send to blocked systemChannel');
      },
    };
    const fallbackGuild = {
      id: 'guild-join-2',
      name: 'Join Guild 2',
      members: {
        me: {
          displayAvatarURL: (): string => 'https://cdn.discordapp.com/embed/avatars/0.png',
        },
      },
      systemChannel: blockedSystemChannel,
      channels: {
        cache: new Collection<string, unknown>([['fallback-chan-1', fallbackChannel]]),
      },
    } as unknown as Guild;

    await guildCreateEvent.execute(fallbackGuild, client);
    assert.equal(fallbackSent.length, 1);
    const fallbackEmbed = fallbackSent[0]?.embeds?.[0];
    assert.notEqual(fallbackEmbed, undefined);
    if (fallbackEmbed !== undefined) {
      assertCleanBotInfoEmbed(fallbackEmbed, 'guildCreate fallback');
    }

    // 3. guild.members.me === null -> degrades safely without throwing
    const nullMeGuild = {
      id: 'guild-join-3',
      name: 'Join Guild 3',
      members: { me: null },
      systemChannel: null,
      channels: { cache: new Collection<string, unknown>() },
    } as unknown as Guild;

    await assert.doesNotReject(async () => {
      await guildCreateEvent.execute(nullMeGuild, client);
    });
  });
});
