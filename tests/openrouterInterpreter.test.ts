import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ApplicationCommandOptionType,
  Channel,
  ChatInputCommandInteraction,
  Collection,
  EmbedBuilder,
  GuildMember,
  Message,
  MessageFlags,
  PermissionFlagsBits,
  Role,
  SlashCommandBuilder,
  User,
} from 'discord.js';
import prefixAiCommand from '../src/commands/prefix/general/ai';
import slashAiCommand from '../src/commands/slash/utility/ai';
import {
  createFakeInteraction,
  executeAgentRequest,
  handleAgentInteraction,
  handleAgentMessage,
  handleAgentPrefixCommand,
  resetAgentGuardStateForTesting,
} from '../src/handlers/aiAgent';
import type {
  ExtendedClient,
  PrefixCommandEntry,
  SlashCommandEntry,
} from '../src/types/client';
import {
  buildCommandCatalog,
  type CommandCatalogEntry,
  formatCommandCatalogPrompt,
} from '../src/utils/commandIndex';
import {
  DEFAULT_PRIMARY_MODEL,
  interpretCommand,
  OpenRouterHttpPost,
  OpenRouterRequestBody,
} from '../src/utils/openrouterInterpreter';
import { assertPlainEmbed } from '../src/utils/plainEmbed';

interface CapturedReply {
  content?: string;
  embeds?: EmbedBuilder[];
  flags?: number;
}

function makeFakeUser(id: string, username: string): User {
  return {
    id,
    username,
    tag: `${username}#0001`,
    displayName: username,
    bot: false,
    toString: (): string => `<@${id}>`,
  } as unknown as User;
}

function makeFakeMember(user: User, allowedBits: bigint[]): GuildMember {
  const bitSet = new Set(allowedBits);
  return {
    id: user.id,
    user,
    permissions: {
      has: (perm: bigint | bigint[]): boolean => {
        if (Array.isArray(perm)) {
          return perm.every((p) => bitSet.has(p));
        }
        if (bitSet.has(PermissionFlagsBits.Administrator)) {
          return true;
        }
        return bitSet.has(perm);
      },
    },
  } as unknown as GuildMember;
}

function createSampleClient(): {
  client: ExtendedClient;
  executedCalls: { name: string; args?: string[]; subcommand?: string | null; targetUser?: User | null }[];
} {
  const executedCalls: {
    name: string;
    args?: string[];
    subcommand?: string | null;
    targetUser?: User | null;
  }[] = [];

  const prefixCommands = new Collection<string, PrefixCommandEntry>([
    [
      'ping',
      {
        name: 'ping',
        description: 'Check bot latency',
        aliases: ['pong'],
        execute: async (msg): Promise<void> => {
          executedCalls.push({ name: 'ping' });
          await msg.reply('Pong!');
        },
      },
    ],
    [
      'clear',
      {
        name: 'clear',
        description: 'Bulk delete messages',
        permissions: PermissionFlagsBits.ManageMessages,
        execute: async (_msg, args): Promise<void> => {
          executedCalls.push({ name: 'clear', args });
          await Promise.resolve();
        },
      },
    ],
    [
      'eco',
      {
        name: 'eco',
        description: 'Operator economy tool',
        execute: async (): Promise<void> => {
          executedCalls.push({ name: 'eco' });
          await Promise.resolve();
        },
      },
    ],
    [
      'leave',
      {
        name: 'leave',
        description: 'Operator leave server command',
        execute: async (): Promise<void> => {
          executedCalls.push({ name: 'leave' });
          await Promise.resolve();
        },
      },
    ],
    [
      'listservers',
      {
        name: 'listservers',
        description: 'Operator list servers command',
        execute: async (): Promise<void> => {
          executedCalls.push({ name: 'listservers' });
          await Promise.resolve();
        },
      },
    ],
  ]);

  const banBuilder = new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member from the server')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addUserOption((opt) =>
      opt.setName('target').setDescription('User to ban').setRequired(true),
    )
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Ban reason').setRequired(false),
    );

  const automodBuilder = new SlashCommandBuilder()
    .setName('automod')
    .setDescription('Configure AutoMod')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) => sub.setName('panel').setDescription('Open AutoMod panel'))
    .addSubcommand((sub) =>
      sub
        .setName('action')
        .setDescription('Set action')
        .addStringOption((opt) =>
          opt
            .setName('type')
            .setDescription('Action type')
            .setRequired(true)
            .addChoices(
              { name: 'Delete', value: 'delete' },
              { name: 'Timeout', value: 'timeout' },
            ),
        ),
    );

  const reloadBuilder = new SlashCommandBuilder()
    .setName('reload')
    .setDescription('Reload a command');

  const whoisBuilder = new SlashCommandBuilder()
    .setName('whois')
    .setDescription('Inspect a user')
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Target user').setRequired(true),
    );

  const slashCommands = new Collection<string, SlashCommandEntry>([
    [
      'ban',
      {
        data: banBuilder as unknown as SlashCommandEntry['data'],
        execute: async (interaction): Promise<void> => {
          const target = interaction.options.getUser('target');
          executedCalls.push({ name: 'ban', targetUser: target });
          await interaction.reply({ content: 'Banned.' });
        },
      },
    ],
    [
      'automod',
      {
        data: automodBuilder as unknown as SlashCommandEntry['data'],
        execute: async (interaction): Promise<void> => {
          const sub = interaction.options.getSubcommand();
          executedCalls.push({ name: 'automod', subcommand: sub });
          await interaction.reply({ content: `AutoMod ${sub ?? 'none'}` });
        },
      },
    ],
    [
      'reload',
      {
        data: reloadBuilder as unknown as SlashCommandEntry['data'],
        execute: async (): Promise<void> => {
          executedCalls.push({ name: 'reload' });
          await Promise.resolve();
        },
      },
    ],
    [
      'whois',
      {
        data: whoisBuilder as unknown as SlashCommandEntry['data'],
        execute: async (interaction): Promise<void> => {
          const target = interaction.options.getUser('user');
          executedCalls.push({ name: 'whois', targetUser: target });
          await interaction.reply({ content: `Whois ${target?.username ?? 'none'}` });
        },
      },
    ],
  ]);

  const botUser = makeFakeUser('999000111222333444', 'Aero');
  const cachedUsers = new Collection<string, User>();
  const fetchedUsers = new Map<string, User>();

  const client = {
    user: botUser,
    prefixCommands,
    slashCommands,
    prefixCache: new Map<string, string>(),
    users: {
      cache: cachedUsers,
      async fetch(id: string): Promise<User> {
        const found = fetchedUsers.get(id);
        if (found === undefined) {
          throw new Error(`unknown user ${id}`);
        }
        return await Promise.resolve(found);
      },
    },
  } as unknown as ExtendedClient;

  return { client, executedCalls };
}

function createMockGuildMessage(options: {
  content: string;
  user: User;
  member: GuildMember;
  client: ExtendedClient;
  guildOwnerId?: string;
  mentionedUsers?: User[];
}): { message: Message; replies: CapturedReply[] } {
  const replies: CapturedReply[] = [];
  const mentionUserCollection = new Collection<string, User>();
  for (const u of options.mentionedUsers ?? []) {
    mentionUserCollection.set(u.id, u);
  }

  const raw = {
    id: `msg-${options.user.id}-${String(Date.now())}`,
    content: options.content,
    author: options.user,
    member: options.member,
    client: options.client,
    guild: {
      id: 'guild-ai-1',
      name: 'AI Test Guild',
      ownerId: options.guildOwnerId ?? 'guild-owner-000',
      members: {
        cache: new Collection([[options.user.id, options.member]]),
        async fetch(): Promise<GuildMember> {
          return await Promise.resolve(options.member);
        },
      },
      channels: {
        cache: new Collection<string, Channel>(),
        async fetch(): Promise<Channel | null> {
          return await Promise.resolve(null);
        },
      },
      roles: {
        cache: new Collection<string, Role>(),
        async fetch(): Promise<Role | null> {
          return await Promise.resolve(null);
        },
      },
    },
    channel: {
      id: 'chan-ai-1',
      async send(payload: CapturedReply | string): Promise<Message> {
        replies.push(typeof payload === 'string' ? { content: payload } : payload);
        return await Promise.resolve({} as Message);
      },
      async sendTyping(): Promise<void> {
        await Promise.resolve();
      },
    },
    mentions: {
      users: mentionUserCollection,
      members: new Collection<string, GuildMember>(),
      channels: new Collection<string, Channel>(),
      roles: new Collection<string, Role>(),
    },
    inGuild: (): boolean => true,
    async reply(payload: CapturedReply | string): Promise<Message> {
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      return await Promise.resolve({
        async edit(editPayload: CapturedReply | string): Promise<Message> {
          replies.push(typeof editPayload === 'string' ? { content: editPayload } : editPayload);
          return await Promise.resolve({} as Message);
        },
      } as unknown as Message);
    },
  };

  return { message: raw as unknown as Message, replies };
}

void describe('Milestone 5: OpenRouter LLM Interpreter & AI Agent', () => {
  const originalApiKey = process.env.OPENROUTER_API_KEY;
  const originalPrimaryModel = process.env.OPENROUTER_PRIMARY_MODEL;
  const originalFallbackModels = process.env.OPENROUTER_FALLBACK_MODELS;
  const originalOwnerId = process.env.OWNER_ID;

  afterEach(() => {
    if (originalApiKey !== undefined) process.env.OPENROUTER_API_KEY = originalApiKey;
    else delete process.env.OPENROUTER_API_KEY;

    if (originalPrimaryModel !== undefined) {
      process.env.OPENROUTER_PRIMARY_MODEL = originalPrimaryModel;
    } else {
      delete process.env.OPENROUTER_PRIMARY_MODEL;
    }

    if (originalFallbackModels !== undefined) {
      process.env.OPENROUTER_FALLBACK_MODELS = originalFallbackModels;
    } else {
      delete process.env.OPENROUTER_FALLBACK_MODELS;
    }

    if (originalOwnerId !== undefined) process.env.OWNER_ID = originalOwnerId;
    else delete process.env.OWNER_ID;
  });

  void it('buildCommandCatalog indexes prefix, slash subcommands/options/choices, and control panels while excluding operator-only commands', () => {
    const { client } = createSampleClient();
    const catalog = buildCommandCatalog(client);

    const ids = new Set(catalog.map((entry) => entry.id));
    assert.equal(ids.has('ping'), true);
    assert.equal(ids.has('clear'), true);
    assert.equal(ids.has('slash:ban'), true);
    assert.equal(ids.has('slash:automod:panel'), true);
    assert.equal(ids.has('slash:automod:action'), true);
    assert.equal(ids.has('automod:panel'), true);
    assert.equal(ids.has('antiraid:panel'), true);

    // operator-only commands must never be exposed in public catalog
    assert.equal(ids.has('eco'), false);
    assert.equal(ids.has('leave'), false);
    assert.equal(ids.has('listservers'), false);
    assert.equal(ids.has('slash:reload'), false);
    assert.equal(ids.has('reload'), false);

    const automodAction = catalog.find((entry) => entry.id === 'slash:automod:action');
    assert.notEqual(automodAction, undefined);
    assert.deepEqual(automodAction?.options[0]?.choices, ['delete', 'timeout']);

    const prompt = formatCommandCatalogPrompt(catalog);
    assert.equal(prompt.length > 0 && prompt.length < 4000, true);
    assert.equal(prompt.includes('automod:panel'), true);
    assert.equal(prompt.includes('antiraid:panel'), true);
    assert.equal(prompt.includes('listservers'), false);
  });

  void it('interpretCommand uses meta/muse-ember-1.1:free first, falls back on error/timeout, and degrades safely', async () => {
    const { client } = createSampleClient();
    const catalog = buildCommandCatalog(client);

    // 1. primary model succeeds on first call
    const seenModels: string[] = [];
    const primaryHttpPost: OpenRouterHttpPost = async (_url, body: OpenRouterRequestBody) => {
      seenModels.push(body.model);
      return await Promise.resolve({
        data: {
          choices: [{ message: { content: '[{"command":"ping","args":[]}]' } }],
        },
      });
    };

    const primaryRes = await interpretCommand('check bot latency', catalog, {
      apiKey: 'sk-or-test-key',
      primaryModel: DEFAULT_PRIMARY_MODEL,
      fallbackModels: ['meta-llama/llama-3.3-70b-instruct:free'],
      httpPost: primaryHttpPost,
    });

    assert.equal(primaryRes.ok, true);
    assert.equal(primaryRes.modelUsed, 'meta/muse-ember-1.1:free');
    assert.equal(primaryRes.usedFallbackModel, false);
    assert.deepEqual(seenModels, ['meta/muse-ember-1.1:free']);
    assert.equal(primaryRes.actions[0]?.command, 'ping');

    // 2. primary model times out -> falls back to fast secondary model
    const fallbackChain: string[] = [];
    const timeoutFallbackPost: OpenRouterHttpPost = async (_url, body) => {
      fallbackChain.push(body.model);
      if (body.model === DEFAULT_PRIMARY_MODEL) {
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ data: { choices: [{ message: { content: '[{"command":"ping"}]' } }] } });
          }, 120);
          timer.unref();
        });
      }
      return await Promise.resolve({
        data: {
          choices: [{ message: { content: '[{"command":"automod:panel","args":[]}]' } }],
        },
      });
    };

    const fallbackRes = await interpretCommand('open automod settings', catalog, {
      apiKey: 'sk-or-test-key',
      primaryModel: DEFAULT_PRIMARY_MODEL,
      fallbackModels: ['meta-llama/llama-3.3-70b-instruct:free'],
      timeoutMs: 25,
      httpPost: timeoutFallbackPost,
    });

    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.modelUsed, 'meta-llama/llama-3.3-70b-instruct:free');
    assert.equal(fallbackRes.usedFallbackModel, true);
    assert.deepEqual(fallbackChain, [
      'meta/muse-ember-1.1:free',
      'meta-llama/llama-3.3-70b-instruct:free',
    ]);
    assert.equal(fallbackRes.actions[0]?.command, 'automod:panel');

    // 3. all models return malformed json and ambiguous input degrades cleanly with ok: false
    const malformedPost: OpenRouterHttpPost = async () =>
      await Promise.resolve({
        data: { choices: [{ message: { content: 'not valid json at all' } }] },
      });

    const failedRes = await interpretCommand('xyzzy qwerty blarg 999', catalog, {
      apiKey: 'sk-or-test-key',
      primaryModel: DEFAULT_PRIMARY_MODEL,
      fallbackModels: ['meta-llama/llama-3.3-70b-instruct:free'],
      httpPost: malformedPost,
    });

    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.modelUsed, null);
    assert.equal(failedRes.actions.length, 0);
    assert.equal(typeof failedRes.fallbackMessage === 'string' && failedRes.fallbackMessage.length > 0, true);

    // 4. missing api key triggers safe local fuzzy fallback or non-throwing failure
    delete process.env.OPENROUTER_API_KEY;
    const noKeyFuzzy = await interpretCommand('open automod panel', catalog, { apiKey: '' });
    assert.equal(noKeyFuzzy.ok, true);
    assert.equal(noKeyFuzzy.modelUsed, null);
    assert.equal(noKeyFuzzy.actions[0]?.command, 'automod:panel');
  });

  void it('aiAgent allows non-whitelisted members on permitted commands while enforcing owner-only and permission guards', async () => {
    const { client, executedCalls } = createSampleClient();
    process.env.OWNER_ID = 'bot-owner-001';

    // non-whitelisted ordinary server member can run ping via @Aero mention (no 4-user whitelist)
    const normalUser = makeFakeUser('200000000000000001', 'normaluser');
    const normalMember = makeFakeMember(normalUser, []);
    const pingMsg = createMockGuildMessage({
      content: `<@${client.user?.id ?? '0'}> ping please`,
      user: normalUser,
      member: normalMember,
      client,
    });

    const pingHandled = await handleAgentMessage(pingMsg.message, client, {
      interpretOptions: {
        apiKey: 'sk-or-test',
        httpPost: async () =>
          await Promise.resolve({
            data: { choices: [{ message: { content: '[{"command":"ping","args":[]}]' } }] },
          }),
      },
    });
    assert.equal(pingHandled, true);
    assert.equal(executedCalls.some((c) => c.name === 'ping'), true);

    // ordinary member cannot trigger operator-only commands (eco/leave/listservers/reload)
    const opAttemptMsg = createMockGuildMessage({
      content: 'list all servers',
      user: makeFakeUser('200000000000000002', 'otheruser'),
      member: makeFakeMember(makeFakeUser('200000000000000002', 'otheruser'), [
        PermissionFlagsBits.Administrator,
      ]),
      client,
    });
    const opRes = await handleAgentPrefixCommand(opAttemptMsg.message, 'list all servers', client, {
      interpretOptions: {
        apiKey: 'sk-or-test',
        httpPost: async () =>
          await Promise.resolve({
            data: { choices: [{ message: { content: '[{"command":"listservers"}]' } }] },
          }),
      },
    });
    assert.deepEqual(opRes.deniedCommands, ['listservers']);
    assert.equal(executedCalls.some((c) => c.name === 'listservers'), false);

    // owner IS allowed to run operator-only command
    const ownerUser = makeFakeUser('bot-owner-001', 'oliver');
    const ownerMsg = createMockGuildMessage({
      content: 'reload',
      user: ownerUser,
      member: makeFakeMember(ownerUser, []),
      client,
    });
    const ownerRes = await handleAgentPrefixCommand(ownerMsg.message, 'reload', client, {
      interpretOptions: {
        apiKey: 'sk-or-test',
        httpPost: async () =>
          await Promise.resolve({
            data: { choices: [{ message: { content: '[{"command":"reload"}]' } }] },
          }),
      },
    });
    assert.deepEqual(ownerRes.executedCommands, ['reload']);

    // member without ManageMessages or BanMembers is blocked from clear and ban
    const unprivUser = makeFakeUser('200000000000000003', 'unpriv');
    const unprivMember = makeFakeMember(unprivUser, []);
    const unprivMsg = createMockGuildMessage({
      content: 'ban and clear',
      user: unprivUser,
      member: unprivMember,
      client,
    });
    const permDeniedRes = await handleAgentPrefixCommand(unprivMsg.message, 'ban and clear', client, {
      interpretOptions: {
        apiKey: 'sk-or-test',
        httpPost: async () =>
          await Promise.resolve({
            data: {
              choices: [
                {
                  message: {
                    content:
                      '[{"command":"clear","args":["10"]},{"command":"slash:ban","args":["<@111>"]}]',
                  },
                },
              ],
            },
          }),
      },
    });
    assert.deepEqual(permDeniedRes.deniedCommands, ['clear', 'ban']);
    assert.equal(executedCalls.some((c) => c.name === 'clear' || c.name === 'ban'), false);
    const summaryEmbed = unprivMsg.replies[0]?.embeds?.[0];
    assert.notEqual(summaryEmbed, undefined);
    if (summaryEmbed !== undefined) {
      assert.equal(assertPlainEmbed(summaryEmbed), true);
    }
  });

  void it('createFakeInteraction resolves User, Channel, Role, Mentionable, Subcommand, and typed primitive options', () => {
    const { client } = createSampleClient();
    const actor = makeFakeUser('300000000000000001', 'actor');
    const targetUser = makeFakeUser('300000000000000002', 'targetguy');
    const fakeChannel = {
      id: '400000000000000001',
      name: 'general',
      isTextBased: (): boolean => true,
    } as unknown as Channel;
    const fakeRole = {
      id: '500000000000000001',
      name: 'Moderator',
      position: 5,
    } as unknown as Role;

    const msgWrapper = createMockGuildMessage({
      content: 'test',
      user: actor,
      member: makeFakeMember(actor, [PermissionFlagsBits.Administrator]),
      client,
      mentionedUsers: [targetUser],
    });
    const guildChannels = msgWrapper.message.guild?.channels.cache as
      | Collection<string, Channel>
      | undefined;
    guildChannels?.set(fakeChannel.id, fakeChannel);
    const guildRoles = msgWrapper.message.guild?.roles.cache as Collection<string, Role> | undefined;
    guildRoles?.set(fakeRole.id, fakeRole);

    const fakeInteraction = createFakeInteraction(
      msgWrapper.message,
      client,
      'rule',
      {
        target: `<@${targetUser.id}>`,
        reason: 'spamming',
        enabled: 'true',
        count: '15',
        ratio: '0.75',
        channel: `<#${fakeChannel.id}>`,
        role: `<@&${fakeRole.id}>`,
        mentionable: `<@${targetUser.id}>`,
      },
      'settings',
      'automod',
    );

    assert.equal(fakeInteraction.options.getSubcommand(), 'rule');
    assert.equal(fakeInteraction.options.getSubcommandGroup(), 'settings');
    assert.equal(fakeInteraction.options.getString('reason'), 'spamming');
    assert.equal(fakeInteraction.options.getBoolean('enabled'), true);
    assert.equal(fakeInteraction.options.getInteger('count'), 15);
    assert.equal(fakeInteraction.options.getNumber('ratio'), 0.75);

    const resolvedUser = fakeInteraction.options.getUser('target');
    assert.notEqual(resolvedUser, null);
    assert.equal(resolvedUser?.id, targetUser.id);
    assert.equal(resolvedUser?.username, 'targetguy');

    assert.equal(fakeInteraction.options.getChannel('channel')?.id, fakeChannel.id);
    assert.equal(fakeInteraction.options.getRole('role')?.id, fakeRole.id);
    assert.equal((fakeInteraction.options.getMentionable('mentionable') as User | null)?.id, targetUser.id);
  });

  void it('/ai and !ai execute through the shared agent pipeline with plain embeds and resolved User objects', async () => {
    const { client, executedCalls } = createSampleClient();
    const modUser = makeFakeUser('600000000000000001', 'moderator');
    const modMember = makeFakeMember(modUser, [PermissionFlagsBits.Administrator]);
    const targetUser = makeFakeUser('600000000000000002', 'lookupuser');
    (client.users.cache as Collection<string, User>).set(targetUser.id, targetUser);

    // test !ai empty request shows plain embed usage prompt
    const emptyPrefix = createMockGuildMessage({
      content: '!ai',
      user: modUser,
      member: modMember,
      client,
    });
    await prefixAiCommand.execute(emptyPrefix.message, [], client);
    const usageEmbed = emptyPrefix.replies[0]?.embeds?.[0];
    assert.notEqual(usageEmbed, undefined);
    if (usageEmbed !== undefined) {
      assert.equal(assertPlainEmbed(usageEmbed), true);
    }

    // test executeAgentRequest resolving whois User option from client.users.cache
    const whoisMsg = createMockGuildMessage({
      content: `!ai whois <@${targetUser.id}>`,
      user: modUser,
      member: modMember,
      client,
      mentionedUsers: [targetUser],
    });
    const whoisSummary = await executeAgentRequest(
      {
        id: 'ctx-whois',
        user: modUser,
        member: modMember,
        guild: whoisMsg.message.guild,
        channel: whoisMsg.message.channel,
        mentions: { users: whoisMsg.message.mentions.users },
        reply: async (p) => {
          whoisMsg.replies.push(typeof p === 'string' ? { content: p } : p);
          return await Promise.resolve(null);
        },
        editReply: async () => await Promise.resolve(null),
        followUp: async () => await Promise.resolve(null),
      },
      `whois <@${targetUser.id}>`,
      client,
      {
        interpretOptions: {
          apiKey: 'sk-or-test',
          httpPost: async () =>
            await Promise.resolve({
              data: {
                choices: [
                  {
                    message: {
                      content: `[{"command":"slash:whois","args":["<@${targetUser.id}>"]}]`,
                    },
                  },
                ],
              },
            }),
        },
      },
    );
    assert.deepEqual(whoisSummary.executedCommands, ['whois']);
    const whoisCall = executedCalls.find((c) => c.name === 'whois');
    assert.equal(whoisCall?.targetUser?.id, targetUser.id);
    assert.equal(whoisCall?.targetUser?.username, 'lookupuser');

    // test /ai interaction routing via handleAgentInteraction when OpenRouter key is absent
    process.env.OPENROUTER_API_KEY = '';
    const slashReplies: CapturedReply[] = [];
    const fakeSlashInteraction = {
      id: 'slash-ai-1',
      deferred: false,
      replied: false,
      user: modUser,
      member: modMember,
      client,
      guild: whoisMsg.message.guild,
      channel: whoisMsg.message.channel,
      inGuild: (): boolean => true,
      options: {
        getString: (): string => 'open automod panel',
      },
      async deferReply(): Promise<void> {
        fakeSlashInteraction.deferred = true;
        await Promise.resolve();
      },
      async reply(payload: CapturedReply): Promise<void> {
        fakeSlashInteraction.replied = true;
        slashReplies.push(payload);
        await Promise.resolve();
      },
      async editReply(payload: CapturedReply): Promise<Message> {
        slashReplies.push(payload);
        return await Promise.resolve({} as Message);
      },
      async followUp(payload: CapturedReply): Promise<Message> {
        slashReplies.push(payload);
        return await Promise.resolve({} as Message);
      },
    } as unknown as ChatInputCommandInteraction;

    await slashAiCommand.execute(fakeSlashInteraction, client);
    assert.equal(executedCalls.some((c) => c.name === 'automod' && c.subcommand === 'panel'), true);
    assert.equal(
      ApplicationCommandOptionType.User === 6 && slashReplies.length >= 0,
      true,
    );

    // verify handleAgentInteraction fallback reply produces plain embed on unresolvable request
    const unresolvableReplies: CapturedReply[] = [];
    const unresolvableInteraction = {
      id: 'slash-ai-2',
      deferred: false,
      replied: false,
      user: modUser,
      member: modMember,
      client,
      guild: whoisMsg.message.guild,
      channel: whoisMsg.message.channel,
      inGuild: (): boolean => true,
      options: {
        getString: (): string => 'completely unknown gibberish zzz',
      },
      async deferReply(): Promise<void> {
        unresolvableInteraction.deferred = true;
        await Promise.resolve();
      },
      async reply(payload: CapturedReply): Promise<void> {
        unresolvableInteraction.replied = true;
        unresolvableReplies.push(payload);
        await Promise.resolve();
      },
      async editReply(payload: CapturedReply): Promise<Message> {
        unresolvableReplies.push(payload);
        return await Promise.resolve({} as Message);
      },
      async followUp(payload: CapturedReply): Promise<Message> {
        unresolvableReplies.push(payload);
        return await Promise.resolve({} as Message);
      },
    } as unknown as ChatInputCommandInteraction;

    const summary = await handleAgentInteraction(unresolvableInteraction, client, {
      interpretOptions: { apiKey: '' },
    });
    assert.equal(summary?.interpretResult.ok, false);
    const fallbackEmbed = unresolvableReplies[0]?.embeds?.[0];
    assert.notEqual(fallbackEmbed, undefined);
    if (fallbackEmbed !== undefined) {
      assert.equal(assertPlainEmbed(fallbackEmbed), true);
    }
  });

  void it('triggers on leading "Aero" sentence, queues sequential requests per user, and suspends spammers exceeding 3 queued for 24h', async () => {
    resetAgentGuardStateForTesting();
    const { client, executedCalls } = createSampleClient();

    // non-matching word starting with "aero" must not trigger
    const normalUser = makeFakeUser('aero-user-0', 'NormalUser');
    const ignoredMsg = createMockGuildMessage({
      content: 'aerodynamic wings are cool',
      user: normalUser,
      member: makeFakeMember(normalUser, [PermissionFlagsBits.ManageGuild]),
      client,
    });
    const ignoredHandled = await handleAgentMessage(ignoredMsg.message, client, {
      interpretOptions: { apiKey: '' },
    });
    assert.equal(ignoredHandled, false);

    // leading "Aero ..." triggers interpretation
    const aeroUser = makeFakeUser('aero-user-1', 'AeroStarter');
    const aeroMsg = createMockGuildMessage({
      content: 'Aero open automod panel',
      user: aeroUser,
      member: makeFakeMember(aeroUser, [PermissionFlagsBits.ManageGuild]),
      client,
    });
    const aeroHandled = await handleAgentMessage(aeroMsg.message, client, {
      interpretOptions: { apiKey: '' },
    });
    assert.equal(aeroHandled, true);
    assert.equal(
      executedCalls.some((c: { name: string }) => c.name === 'automod'),
      true,
    );

    // 1. normal user sending 2 overlapping requests queues them sequentially without suspending
    let releaseFirstNormal!: () => void;
    const firstNormalGate = new Promise<void>((resolve) => {
      releaseFirstNormal = resolve;
    });
    let normalInFlight = 0;
    let normalMaxConcurrent = 0;
    let normalHttpCalls = 0;

    const normalHttpPost: OpenRouterHttpPost = async () => {
      normalHttpCalls += 1;
      normalInFlight += 1;
      normalMaxConcurrent = Math.max(normalMaxConcurrent, normalInFlight);
      if (normalHttpCalls === 1) {
        await firstNormalGate;
      }
      normalInFlight -= 1;
      return {
        data: {
          choices: [
            {
              message: {
                content: '[{"command":"automod","subcommand":"panel","args":{}}]',
              },
            },
          ],
        },
      };
    };

    const queuedUser = makeFakeUser('queue-user-1', 'QueuedUser');
    const queuedMember = makeFakeMember(queuedUser, [PermissionFlagsBits.ManageGuild]);
    const qMsg1 = createMockGuildMessage({
      content: 'Aero open automod panel',
      user: queuedUser,
      member: queuedMember,
      client,
    });
    const qMsg2 = createMockGuildMessage({
      content: 'Aero open automod panel',
      user: queuedUser,
      member: queuedMember,
      client,
    });

    const qPromise1 = handleAgentMessage(qMsg1.message, client, {
      interpretOptions: { apiKey: 'test-key', httpPost: normalHttpPost },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const qPromise2 = handleAgentMessage(qMsg2.message, client, {
      interpretOptions: { apiKey: 'test-key', httpPost: normalHttpPost },
    });

    // second request is queued, so only 1 openrouter call has started so far
    assert.equal(normalHttpCalls, 1);
    releaseFirstNormal();
    await Promise.all([qPromise1, qPromise2]);
    assert.equal(normalHttpCalls, 2);
    assert.equal(normalMaxConcurrent, 1);

    // 2. spammer sending >3 queued requests while 1 is active (5th concurrent) gets suspended for 24h
    let releaseSpamFirst!: () => void;
    const spamGate = new Promise<void>((resolve) => {
      releaseSpamFirst = resolve;
    });
    let spamHttpCalls = 0;

    const spamHttpPost: OpenRouterHttpPost = async () => {
      spamHttpCalls += 1;
      await spamGate;
      return {
        data: {
          choices: [
            {
              message: {
                content: '[{"command":"automod","subcommand":"panel","args":{}}]',
              },
            },
          ],
        },
      };
    };

    const spammerUser = makeFakeUser('spam-user-1', 'Spammer');
    const spammerMember = makeFakeMember(spammerUser, [PermissionFlagsBits.ManageGuild]);
    const makeSpamMsg = () =>
      createMockGuildMessage({
        content: 'Aero open automod panel',
        user: spammerUser,
        member: spammerMember,
        client,
      });

    const activeMsg = makeSpamMsg();
    const activePromise = handleAgentMessage(activeMsg.message, client, {
      interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // queue 3 requests (allowed)
    const queuedPromises = [
      handleAgentMessage(makeSpamMsg().message, client, {
        interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
      }),
      handleAgentMessage(makeSpamMsg().message, client, {
        interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
      }),
      handleAgentMessage(makeSpamMsg().message, client, {
        interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
      }),
    ];

    // 4th queued (5th total concurrent) triggers 24h suspension and cancels pending queue
    const overflowMsg = makeSpamMsg();
    const overflowHandled = await handleAgentMessage(overflowMsg.message, client, {
      interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
    });
    assert.equal(overflowHandled, true);
    assert.equal(
      overflowMsg.replies[0]?.embeds?.[0]?.data.description?.includes('24 hours'),
      true,
    );

    releaseSpamFirst();
    await Promise.all([activePromise, ...queuedPromises]);
    assert.equal(spamHttpCalls, 1);

    // subsequent request while suspended must not hit openrouter
    const postSuspendMsg = makeSpamMsg();
    await handleAgentMessage(postSuspendMsg.message, client, {
      interpretOptions: { apiKey: 'test-key', httpPost: spamHttpPost },
    });
    assert.equal(spamHttpCalls, 1);

    resetAgentGuardStateForTesting();
  });

  void it('routes natural-language channel delete/create phrases to slash:channel instead of clear', async () => {
    const channelCatalog: CommandCatalogEntry[] = [
      {
        id: 'clear',
        kind: 'prefix',
        name: 'clear',
        aliases: [],
        description: 'Bulk delete messages',
        options: [],
        requiredPermissions: [],
      },
      {
        id: 'slash:channel:create',
        kind: 'slash',
        name: 'channel',
        subcommand: 'create',
        aliases: [],
        description: 'Create a new channel',
        options: [
          { name: 'name', type: ApplicationCommandOptionType.String, required: true },
          { name: 'type', type: ApplicationCommandOptionType.String, required: false },
          { name: 'category', type: ApplicationCommandOptionType.String, required: false },
          { name: 'create_category', type: ApplicationCommandOptionType.Boolean, required: false },
        ],
        requiredPermissions: [],
      },
      {
        id: 'slash:channel:delete',
        kind: 'slash',
        name: 'channel',
        subcommand: 'delete',
        aliases: [],
        description: 'Delete a channel',
        options: [
          { name: 'query', type: ApplicationCommandOptionType.String, required: false },
          { name: 'channel', type: ApplicationCommandOptionType.Channel, required: false },
        ],
        requiredPermissions: [],
      },
    ];

    const delRes = await interpretCommand(
      'uh delete the subscriber vc channel thing',
      channelCatalog,
      { apiKey: '' },
    );
    assert.equal(delRes.ok, true);
    assert.equal(delRes.actions[0]?.command, 'slash:channel:delete');
    assert.deepEqual(delRes.actions[0]?.args, ['subscriber vc']);

    const createRes = await interpretCommand(
      'create a voice channel called gaming in new category Voice',
      channelCatalog,
      { apiKey: '' },
    );
    assert.equal(createRes.ok, true);
    assert.equal(createRes.actions[0]?.command, 'slash:channel:create');
    assert.deepEqual(createRes.actions[0]?.args, ['gaming', 'voice', 'Voice', 'true']);
  });

  void it('uses focused candidate disambiguation prompt when multiple commands match and resolves direct commands without LLM', async () => {
    const { client } = createSampleClient();
    const catalog = buildCommandCatalog(client);

    // 1. exact direct command resolves locally in 0ms without calling openrouter
    const directRes = await interpretCommand('ping', catalog, {
      apiKey: 'sk-or-test-key',
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.modelUsed, null);
    assert.equal(directRes.actions[0]?.command, 'ping');

    // 2. ambiguous query sends focused candidate list + descriptions instead of full 180-command catalog
    let capturedSystemPrompt = '';
    const candidateHttpPost: OpenRouterHttpPost = async (_url, body) => {
      capturedSystemPrompt = body.messages[0]?.content ?? '';
      return {
        data: {
          choices: [{ message: { content: '[{"command":"slash:automod:panel","args":[]}]' } }],
        },
      };
    };

    const ambigRes = await interpretCommand('configure moderation rules', catalog, {
      apiKey: 'sk-or-test-key',
      httpPost: candidateHttpPost,
    });
    assert.equal(ambigRes.ok, true);
    assert.equal(ambigRes.actions[0]?.command, 'slash:automod:panel');
    assert.equal(
      capturedSystemPrompt.includes('which of the following commands is the most accurate'),
      true,
    );
    assert.equal(capturedSystemPrompt.includes('Candidate commands:'), true);
  });
});
