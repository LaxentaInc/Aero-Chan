import { ApplicationCommandOptionType, Collection } from 'discord.js';
import type { PrefixCommandEntry, SlashCommandEntry } from '../types/client';

// operator-only commands excluded from the public llm catalog to prevent privilege discovery
export const OPERATOR_ONLY_COMMANDS = new Set<string>([
  'eco',
  'ecoaddmoney',
  'leave',
  'leaveserver',
  'listservers',
  'listserver',
  'reload',
]);

export type CommandCatalogKind = 'prefix' | 'slash' | 'control';

export interface CommandOptionSummary {
  name: string;
  type: number;
  required: boolean;
  description?: string;
  choices?: string[];
}

export interface CommandCatalogEntry {
  id: string;
  kind: CommandCatalogKind;
  name: string;
  subcommand?: string;
  subcommandGroup?: string;
  description: string;
  aliases: string[];
  options: CommandOptionSummary[];
  defaultMemberPermissions?: string | null;
  requiredPermissions?: string[];
}

export interface FuzzyCommandMatch {
  entry: CommandCatalogEntry;
  confidence: number;
  method: string;
}

export interface CommandCandidateMatch {
  entry: CommandCatalogEntry;
  score: number;
}

export interface CommandIndexClient {
  prefixCommands?: Collection<string, PrefixCommandEntry> | Map<string, PrefixCommandEntry>;
  slashCommands?: Collection<string, SlashCommandEntry> | Map<string, SlashCommandEntry>;
}

interface RawSlashOption {
  name?: unknown;
  type?: unknown;
  required?: unknown;
  description?: unknown;
  choices?: unknown;
  options?: unknown;
}

interface RawSlashCommandJson {
  name?: unknown;
  description?: unknown;
  default_member_permissions?: unknown;
  options?: unknown;
}

const SLASH_SUBCOMMAND_TYPE: number = ApplicationCommandOptionType.Subcommand;
const SLASH_SUBCOMMAND_GROUP_TYPE: number = ApplicationCommandOptionType.SubcommandGroup;

// semantic synonyms mapping natural-language verbs and shorthand phrases to canonical catalog ids or command names
const SEMANTIC_SYNONYMS: Record<string, string | undefined> = {
  delete: 'clear',
  purge: 'clear',
  clean: 'clear',
  prune: 'clear',
  erase: 'clear',
  wipe: 'clear',
  purgemessages: 'clear',
  delmsg: 'clear',
  delmessages: 'clear',
  clearmsg: 'clear',
  deletemsg: 'clear',
  clearmsgs: 'clear',
  createchannel: 'slash:channel:create',
  makechannel: 'slash:channel:create',
  newchannel: 'slash:channel:create',
  deletechannel: 'slash:channel:delete',
  removechannel: 'slash:channel:delete',
  delchannel: 'slash:channel:delete',
  google: 'slash:googlesearch',
  googlesearch: 'slash:googlesearch',
  websearch: 'slash:googlesearch',
  searchweb: 'slash:googlesearch',
  wallpaper: 'slash:wallpaper',
  wallpapers: 'slash:wallpaper',
  wp: 'slash:wallpaper',
  background: 'slash:wallpaper',
  userpurge: 'purgeuser',
  userclear: 'purgeuser',
  mute: 'timeout',
  silence: 'timeout',
  hush: 'timeout',
  unmute: 'untimeout',
  unsilence: 'untimeout',
  banish: 'ban',
  exile: 'ban',
  permaban: 'ban',
  tban: 'tempban',
  temporaryban: 'tempban',
  timeban: 'tempban',
  boot: 'kick',
  eject: 'kick',
  pardon: 'unban',
  forgive: 'unban',
  strike: 'warn',
  warning: 'warn',
  caution: 'warn',
  freeze: 'lock',
  lockdown: 'lock',
  unfreeze: 'unlock',
  money: 'balance',
  bal: 'balance',
  coins: 'balance',
  wallet: 'balance',
  cash: 'balance',
  gamble: 'cf',
  coinflip: 'cf',
  flip: 'cf',
  bet: 'cf',
  slot: 'slots',
  slotmachine: 'slots',
  spin: 'slots',
  give: 'pay',
  send: 'pay',
  transfer: 'pay',
  job: 'work',
  grind: 'work',
  earn: 'work',
  claim: 'daily',
  reward: 'daily',
  lb: 'leaderboard',
  top: 'leaderboard',
  ranking: 'leaderboard',
  pfp: 'avatar',
  profilepic: 'avatar',
  dp: 'avatar',
  latency: 'ping',
  pong: 'ping',
  speed: 'ping',
  commands: 'help',
  cmds: 'help',
  menu: 'help',
  botinfo: 'info',
  about: 'info',
  stats: 'info',
  addbot: 'invite',
  funny: 'meme',
  joke: 'meme',
  speak: 'say',
  echo: 'say',
  vote: 'poll',
  survey: 'poll',
  brb: 'afk',
  away: 'afk',
  userinfo: 'whois',
  who: 'whois',
  ui: 'whois',
  lookup: 'whois',
  profile: 'whois',
  serverinfo: 'server',
  si: 'server',
  guild: 'server',
  guildinfo: 'server',
  suggestion: 'suggest',
  feedback: 'suggest',
  idea: 'suggest',
  prefix: 'setprefix',
  changeprefix: 'setprefix',
  addrole: 'roleall',
  giverole: 'roleall',
  massrole: 'roleall',
  scan: 'urlscan',
  scanurl: 'urlscan',
  checksafe: 'urlscan',
  checkurl: 'urlscan',
  urlcheck: 'urlscan',
  linkscan: 'urlscan',
  play: 'slash:music:play',
  song: 'slash:music:play',
  listen: 'slash:music:play',
  stream: 'slash:music:play',
  queue: 'slash:music:queue',
  q: 'slash:music:queue',
  playlist: 'slash:music:queue',
  skip: 'slash:music:skip',
  next: 'slash:music:skip',
  skipsong: 'slash:music:skip',
  stop: 'slash:music:stop',
  stopmusic: 'slash:music:stop',
  stopsong: 'slash:music:stop',
  nowplaying: 'slash:music:nowplaying',
  np: 'slash:music:nowplaying',
  playing: 'slash:music:nowplaying',
  loop: 'slash:music:loop',
  repeat: 'slash:music:loop',
  disconnect: 'slash:music:disconnect',
  dc: 'slash:music:disconnect',
  clearqueue: 'slash:music:clear',
  automod: 'automod:panel',
  automodpanel: 'automod:panel',
  antiraid: 'antiraid:panel',
  antiraidpanel: 'antiraid:panel',
  raidpanel: 'antiraid:panel',
  raidstatus: 'slash:antiraid:status',
  antiraidstatus: 'slash:antiraid:status',
  antiraidtoggle: 'slash:antiraid:toggle',
  raidtoggle: 'slash:antiraid:toggle',
  emergencydisable: 'slash:antiraid:emergency',
  emergencyoff: 'slash:antiraid:emergency',
  panicmode: 'slash:antiraid:emergency',
  raidstats: 'slash:antiraid:stats',
};

const STOP_WORDS = new Set<string>([
  'a',
  'an',
  'the',
  'please',
  'can',
  'you',
  'could',
  'would',
  'me',
  'my',
  'for',
  'to',
  'in',
  'on',
  'of',
  'this',
  'that',
  'aero',
  'bot',
  'command',
  'run',
  'execute',
  'open',
  'show',
  'check',
  'get',
]);

// normalizes permission resolvable arrays or single values into human-readable permission labels
function normalizePermissions(permissions: unknown): string[] {
  if (permissions === undefined || permissions === null) {
    return [];
  }
  if (Array.isArray(permissions)) {
    return permissions.map((item) => String(item));
  }
  if (typeof permissions === 'string' || typeof permissions === 'number' || typeof permissions === 'bigint') {
    return [String(permissions)];
  }
  return [];
}

// extracts raw json metadata from either a SlashCommandBuilder instance or plain descriptor object
function extractSlashDataJson(entry: SlashCommandEntry): RawSlashCommandJson {
  const dataObj = entry.data as unknown as RawSlashCommandJson & { toJSON?: () => RawSlashCommandJson };
  if (typeof dataObj.toJSON === 'function') {
    return dataObj.toJSON();
  }
  return dataObj;
}

// parses option summaries and choice values from raw slash command option descriptors
function parseOptionSummaries(rawOptions: unknown): CommandOptionSummary[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const summaries: CommandOptionSummary[] = [];
  for (const item of rawOptions) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const opt = item as RawSlashOption;
    const optType = typeof opt.type === 'number' ? opt.type : 3;
    if (optType === SLASH_SUBCOMMAND_TYPE || optType === SLASH_SUBCOMMAND_GROUP_TYPE) {
      continue;
    }
    const optName = typeof opt.name === 'string' ? opt.name : '';
    if (optName.length === 0) {
      continue;
    }
    const choices: string[] = [];
    if (Array.isArray(opt.choices)) {
      for (const choiceItem of opt.choices) {
        if (typeof choiceItem === 'object' && choiceItem !== null) {
          const val = (choiceItem as { value?: unknown; name?: unknown }).value ??
            (choiceItem as { name?: unknown }).name;
          if (typeof val === 'string' || typeof val === 'number') {
            choices.push(String(val));
          }
        }
      }
    }
    summaries.push({
      name: optName,
      type: optType,
      required: opt.required === true,
      description: typeof opt.description === 'string' ? opt.description : undefined,
      choices: choices.length > 0 ? choices : undefined,
    });
  }
  return summaries;
}

// checks whether a command name or any alias belongs to the operator-only exclusion list
export function isOperatorOnlyCommandName(name: string, aliases: string[] = []): boolean {
  const normalized = name.trim().toLowerCase();
  if (OPERATOR_ONLY_COMMANDS.has(normalized)) {
    return true;
  }
  for (const alias of aliases) {
    if (OPERATOR_ONLY_COMMANDS.has(alias.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

// builds the deduplicated public command catalog from prefix commands, slash commands, and control panels
export function buildCommandCatalog(client: CommandIndexClient): CommandCatalogEntry[] {
  const catalog: CommandCatalogEntry[] = [];
  const seenIds = new Set<string>();
  const seenPrefixNames = new Set<string>();

  // index prefix commands while deduplicating alias registrations in client.prefixCommands
  if (client.prefixCommands !== undefined) {
    for (const [, cmd] of client.prefixCommands.entries()) {
      const cmdName = typeof cmd.name === 'string' ? cmd.name.trim().toLowerCase() : '';
      if (cmdName.length === 0 || seenPrefixNames.has(cmdName)) {
        continue;
      }
      const aliases = Array.isArray(cmd.aliases)
        ? cmd.aliases
            .map((alias) => alias.trim().toLowerCase())
            .filter((alias) => alias.length > 0 && alias !== cmdName)
        : [];
      if (isOperatorOnlyCommandName(cmdName, aliases)) {
        continue;
      }
      seenPrefixNames.add(cmdName);
      seenIds.add(cmdName);
      catalog.push({
        id: cmdName,
        kind: 'prefix',
        name: cmdName,
        description: typeof cmd.description === 'string' && cmd.description.trim().length > 0
          ? cmd.description.trim()
          : `Run prefix command ${cmdName}`,
        aliases,
        options: [],
        requiredPermissions: normalizePermissions(cmd.permissions),
      });
    }
  }

  // index slash commands, expanding subcommands and subcommand groups into distinct entries
  if (client.slashCommands !== undefined) {
    for (const [key, cmd] of client.slashCommands.entries()) {
      const rawJson = extractSlashDataJson(cmd);
      const baseName = (
        typeof rawJson.name === 'string' && rawJson.name.trim().length > 0
          ? rawJson.name
          : key
      )
        .trim()
        .toLowerCase();
      if (baseName.length === 0 || isOperatorOnlyCommandName(baseName)) {
        continue;
      }

      const baseDescription =
        typeof rawJson.description === 'string' && rawJson.description.trim().length > 0
          ? rawJson.description.trim()
          : `Run slash command ${baseName}`;
      const rawDefaultPerms = rawJson.default_member_permissions;
      const defaultPerms =
        typeof rawDefaultPerms === 'string' ||
        typeof rawDefaultPerms === 'number' ||
        typeof rawDefaultPerms === 'bigint'
          ? String(rawDefaultPerms)
          : null;

      const rawOptions = Array.isArray(rawJson.options) ? rawJson.options : [];
      let hasSubcommands = false;

      for (const item of rawOptions) {
        if (typeof item !== 'object' || item === null) {
          continue;
        }
        const opt = item as RawSlashOption;
        const optType = typeof opt.type === 'number' ? opt.type : 0;

        if (optType === SLASH_SUBCOMMAND_TYPE && typeof opt.name === 'string') {
          hasSubcommands = true;
          const subName = opt.name.trim().toLowerCase();
          const entryId = `slash:${baseName}:${subName}`;
          if (!seenIds.has(entryId)) {
            seenIds.add(entryId);
            catalog.push({
              id: entryId,
              kind: 'slash',
              name: baseName,
              subcommand: subName,
              description:
                typeof opt.description === 'string' && opt.description.trim().length > 0
                  ? opt.description.trim()
                  : baseDescription,
              aliases: [],
              options: parseOptionSummaries(opt.options),
              defaultMemberPermissions: defaultPerms,
            });
          }
        } else if (
          optType === SLASH_SUBCOMMAND_GROUP_TYPE &&
          typeof opt.name === 'string' &&
          Array.isArray(opt.options)
        ) {
          hasSubcommands = true;
          const groupName = opt.name.trim().toLowerCase();
          for (const nestedItem of opt.options) {
            if (typeof nestedItem !== 'object' || nestedItem === null) {
              continue;
            }
            const nestedOpt = nestedItem as RawSlashOption;
            if (nestedOpt.type === SLASH_SUBCOMMAND_TYPE && typeof nestedOpt.name === 'string') {
              const subName = nestedOpt.name.trim().toLowerCase();
              const entryId = `slash:${baseName}:${groupName}:${subName}`;
              if (!seenIds.has(entryId)) {
                seenIds.add(entryId);
                catalog.push({
                  id: entryId,
                  kind: 'slash',
                  name: baseName,
                  subcommandGroup: groupName,
                  subcommand: subName,
                  description:
                    typeof nestedOpt.description === 'string' && nestedOpt.description.trim().length > 0
                      ? nestedOpt.description.trim()
                      : baseDescription,
                  aliases: [],
                  options: parseOptionSummaries(nestedOpt.options),
                  defaultMemberPermissions: defaultPerms,
                });
              }
            }
          }
        }
      }

      if (!hasSubcommands) {
        const entryId = `slash:${baseName}`;
        if (!seenIds.has(entryId)) {
          seenIds.add(entryId);
          catalog.push({
            id: entryId,
            kind: 'slash',
            name: baseName,
            description: baseDescription,
            aliases: [],
            options: parseOptionSummaries(rawOptions),
            defaultMemberPermissions: defaultPerms,
          });
        }
      }
    }
  }

  // register interactive in-discord control panels so natural language can open them directly
  const controlPanels: CommandCatalogEntry[] = [
    {
      id: 'automod:panel',
      kind: 'control',
      name: 'automod',
      subcommand: 'panel',
      description: 'Open interactive AutoMod configuration panel in Discord',
      aliases: ['automod panel', 'automodpanel'],
      options: [],
      requiredPermissions: ['Administrator', 'ManageGuild'],
    },
    {
      id: 'antiraid:panel',
      kind: 'control',
      name: 'antiraid',
      subcommand: 'panel',
      description: 'Open interactive AntiRaid protection panel in Discord',
      aliases: ['antiraid panel', 'antiraidpanel', 'raid panel'],
      options: [],
      requiredPermissions: ['Administrator', 'ManageGuild'],
    },
  ];

  for (const panel of controlPanels) {
    if (!seenIds.has(panel.id)) {
      seenIds.add(panel.id);
      catalog.push(panel);
    }
  }

  return catalog;
}

// formats a single option signature concisely for the compact llm prompt
function formatOptionSignature(opt: CommandOptionSummary): string {
  const suffix = opt.required ? '' : '?';
  if (opt.choices !== undefined && opt.choices.length > 0) {
    return `${opt.name}${suffix}(${opt.choices.slice(0, 4).join('|')})`;
  }
  return `${opt.name}${suffix}`;
}

// produces a compact prompt summary strictly under maxChars (< 4000) for openrouter inference
export function formatCommandCatalogPrompt(
  catalog: CommandCatalogEntry[],
  maxChars = 3400,
): string {
  const safeCatalog = catalog.filter(
    (entry) => !isOperatorOnlyCommandName(entry.name, entry.aliases),
  );

  const controls = safeCatalog.filter((entry) => entry.kind === 'control');
  const slashEntries = safeCatalog.filter((entry) => entry.kind === 'slash');
  const prefixEntries = safeCatalog.filter((entry) => entry.kind === 'prefix');

  const lines: string[] = [];

  if (controls.length > 0) {
    lines.push(`controls: ${controls.map((entry) => entry.id).join(', ')}`);
  }

  // group slash subcommands under their base command name to save prompt tokens
  const slashGrouped = new Map<string, CommandCatalogEntry[]>();
  for (const entry of slashEntries) {
    const existing = slashGrouped.get(entry.name);
    if (existing !== undefined) {
      existing.push(entry);
    } else {
      slashGrouped.set(entry.name, [entry]);
    }
  }

  const slashParts: string[] = [];
  for (const [baseName, entries] of slashGrouped.entries()) {
    const subParts = entries.map((entry) => {
      const optStr =
        entry.options.length > 0
          ? `[${entry.options.slice(0, 3).map(formatOptionSignature).join(',')}]`
          : '';
      if (entry.subcommandGroup !== undefined && entry.subcommand !== undefined) {
        return `${entry.subcommandGroup}:${entry.subcommand}${optStr}`;
      }
      if (entry.subcommand !== undefined) {
        return `${entry.subcommand}${optStr}`;
      }
      return optStr;
    });
    const joinedSubs = subParts.filter((part) => part.length > 0).join(', ');
    slashParts.push(joinedSubs.length > 0 ? `${baseName}(${joinedSubs})` : baseName);
  }

  if (slashParts.length > 0) {
    lines.push(`slash: ${slashParts.join('; ')}`);
  }

  if (prefixEntries.length > 0) {
    const prefixNames = prefixEntries.map((entry) =>
      entry.aliases.length > 0 ? `${entry.name}(${entry.aliases.slice(0, 2).join('/')})` : entry.name,
    );
    lines.push(`prefix: ${prefixNames.join(', ')}`);
  }

  let output = lines.join('\n');
  if (output.length > maxChars) {
    // trim cleanly at boundary separators so we never emit truncated tokens above maxChars
    const sliced = output.slice(0, Math.max(0, maxChars - 3));
    const lastSep = Math.max(sliced.lastIndexOf(','), sliced.lastIndexOf(';'), sliced.lastIndexOf('\n'));
    output = lastSep > 0 ? `${sliced.slice(0, lastSep)}...` : `${sliced}...`;
  }
  return output;
}

function levenshteinDistance(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev: number[] = Array.from({ length: lb + 1 }, (_, i) => i);
  let curr: number[] = new Array<number>(lb + 1).fill(0);

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const prevVal = prev[j] ?? 0;
      const currLeft = curr[j - 1] ?? 0;
      const prevDiag = prev[j - 1] ?? 0;
      curr[j] = Math.min(prevVal + 1, currLeft + 1, prevDiag + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return prev[lb] ?? Math.max(la, lb);
}

function levenshteinSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

function damerauLevenshteinDistance(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  const d: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));

  for (let i = 0; i <= la; i++) {
    d[i][0] = i;
  }
  for (let j = 0; j <= lb; j++) {
    d[0][j] = j;
  }

  for (let i = 1; i <= la; i++) {
    const row = d[i];
    const prevRow = d[i - 1];
    const prevPrevRow = i > 1 ? d[i - 2] : undefined;

    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const delCost = prevRow[j] + 1;
      const insCost = row[j - 1] + 1;
      const subCost = prevRow[j - 1] + cost;
      let best = Math.min(delCost, insCost, subCost);
      if (
        prevPrevRow !== undefined &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        best = Math.min(best, prevPrevRow[j - 2] + cost);
      }
      row[j] = best;
    }
  }

  return d[la][lb];
}

function damerauSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - damerauLevenshteinDistance(a, b) / maxLen;
}

function jaroWinklerSimilarity(s1: string, s2: string): number {
  if (s1 === s2) return 1;
  const len1 = s1.length;
  const len2 = s2.length;
  if (len1 === 0 || len2 === 0) return 0;

  const matchWindow = Math.max(Math.floor(Math.max(len1, len2) / 2) - 1, 0);
  const s1Matches = new Array<boolean>(len1).fill(false);
  const s2Matches = new Array<boolean>(len2).fill(false);
  let matches = 0;
  let transpositions = 0;

  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, len2);
    for (let j = start; j < end; j++) {
      if ((s2Matches[j] ?? false) || s1[i] !== s2[j]) continue;
      s1Matches[i] = true;
      s2Matches[j] = true;
      matches++;
      break;
    }
  }

  if (matches === 0) return 0;

  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!(s1Matches[i] ?? false)) continue;
    while (!(s2Matches[k] ?? false)) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }

  const jaroScore = (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
  let prefixLen = 0;
  for (let i = 0; i < Math.min(len1, len2, 4); i++) {
    if (s1[i] === s2[i]) prefixLen++;
    else break;
  }

  return jaroScore + prefixLen * 0.1 * (1 - jaroScore);
}

function ngramSimilarity(a: string, b: string, n = 2): number {
  const paddedA = `$${a}$`;
  const paddedB = `$${b}$`;
  const gramsA = new Set<string>();
  const gramsB = new Set<string>();

  for (let i = 0; i <= paddedA.length - n; i++) {
    gramsA.add(paddedA.substring(i, i + n));
  }
  for (let i = 0; i <= paddedB.length - n; i++) {
    gramsB.add(paddedB.substring(i, i + n));
  }

  let intersection = 0;
  for (const gram of gramsA) {
    if (gramsB.has(gram)) intersection++;
  }
  const union = gramsA.size + gramsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isSubsequence(sub: string, str: string): boolean {
  let si = 0;
  for (let i = 0; i < str.length && si < sub.length; i++) {
    if (sub[si] === str[i]) si++;
  }
  return si === sub.length;
}

function scoreStringPair(input: string, target: string): number {
  if (input === target) return 1;
  if (input.length === 0 || target.length === 0) return 0;

  const lev = levenshteinSimilarity(input, target);
  const dam = damerauSimilarity(input, target);
  const jw = jaroWinklerSimilarity(input, target);
  const bi = ngramSimilarity(input, target, 2);
  const tri = ngramSimilarity(input, target, 3);
  const subseq = isSubsequence(input, target) ? Math.min(1, input.length / target.length) : 0;
  const pref = target.startsWith(input) ? 0.7 + 0.3 * (input.length / target.length) : 0;
  const cont = target.includes(input)
    ? 0.55 + 0.3 * (input.length / target.length)
    : input.includes(target)
      ? 0.45 + 0.2 * (target.length / input.length)
      : 0;

  let score =
    lev * 0.15 +
    dam * 0.15 +
    jw * 0.2 +
    bi * 0.1 +
    tri * 0.1 +
    subseq * 0.1 +
    pref * 0.1 +
    cont * 0.1;

  if (target.startsWith(input) && input.length >= 2) {
    score = Math.min(1, score + 0.15);
  }
  return score;
}

function tokenizeInput(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/<@!?\d+>|<#\d+>|<@&\d+>/g, ' ')
    .replace(/[^a-z0-9:_-]+/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

// finds an entry in the catalog matching a canonical id or prefix command name
function findEntryByTarget(
  target: string,
  catalog: CommandCatalogEntry[],
): CommandCatalogEntry | null {
  const lower = target.toLowerCase();

  const exactId = catalog.find((entry) => entry.id.toLowerCase() === lower);
  if (exactId !== undefined) return exactId;

  const prefixExact = catalog.find(
    (entry) => entry.kind === 'prefix' && entry.name.toLowerCase() === lower,
  );
  if (prefixExact !== undefined) return prefixExact;

  const slashExact = catalog.find(
    (entry) => entry.kind === 'slash' && entry.name.toLowerCase() === lower,
  );
  if (slashExact !== undefined) return slashExact;

  const aliasExact = catalog.find((entry) =>
    entry.aliases.some((alias) => alias.toLowerCase() === lower),
  );
  if (aliasExact !== undefined) return aliasExact;

  return null;
}

// deterministic local fuzzy command matcher returning confidence >= 0.75 when intent is clear
export function fuzzyMatchCommand(
  input: string,
  catalog: CommandCatalogEntry[],
): FuzzyCommandMatch | null {
  const safeCatalog = catalog.filter(
    (entry) => !isOperatorOnlyCommandName(entry.name, entry.aliases),
  );
  if (safeCatalog.length === 0) {
    return null;
  }

  const inputLower = input.toLowerCase().trim();
  if (inputLower.length === 0) {
    return null;
  }

  // phase 1: exact catalog id match (e.g. slash:music:play, automod:panel, antiraid:panel, ban)
  const directById = safeCatalog.find((entry) => entry.id.toLowerCase() === inputLower);
  if (directById !== undefined) {
    return { entry: directById, confidence: 1, method: 'exact-id' };
  }

  // phase 2: exact prefix name or alias match (always preferred over slash for single-token parity)
  const directPrefix = safeCatalog.find(
    (entry) =>
      entry.kind === 'prefix' &&
      (entry.name.toLowerCase() === inputLower ||
        entry.aliases.some((alias) => alias.toLowerCase() === inputLower)),
  );
  if (directPrefix !== undefined) {
    return { entry: directPrefix, confidence: 1, method: 'exact-prefix' };
  }

  // phase 3: exact slash base name or "cmd subcommand" phrase match
  const directSlash = safeCatalog.find((entry) => {
    if (entry.kind !== 'slash' && entry.kind !== 'control') {
      return false;
    }
    const baseSub =
      entry.subcommand !== undefined ? `${entry.name} ${entry.subcommand}` : entry.name;
    const colonSub =
      entry.subcommand !== undefined ? `${entry.name}:${entry.subcommand}` : entry.name;
    return (
      entry.name.toLowerCase() === inputLower ||
      baseSub.toLowerCase() === inputLower ||
      colonSub.toLowerCase() === inputLower
    );
  });
  if (directSlash !== undefined) {
    return { entry: directSlash, confidence: 0.98, method: 'exact-slash' };
  }

  // phase 4: semantic synonym lookup on full phrase or compact phrase
  const compactInput = inputLower.replace(/\s+/g, '');
  const phraseSynonym: string | undefined =
    SEMANTIC_SYNONYMS[inputLower] ?? SEMANTIC_SYNONYMS[compactInput];
  if (phraseSynonym !== undefined) {
    const matched = findEntryByTarget(phraseSynonym, safeCatalog);
    if (matched !== null) {
      return { entry: matched, confidence: 0.94, method: 'synonym-phrase' };
    }
  }

  // phase 5: natural-language phrase scoring across meaningful tokens
  const rawTokens = tokenizeInput(inputLower);
  const meaningfulTokens = rawTokens.filter((token) => !STOP_WORDS.has(token));
  const tokensToCheck = meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens;

  // check explicit control panel phrases first so "open automod panel" maps reliably
  if (tokensToCheck.includes('automod') && tokensToCheck.includes('panel')) {
    const automodPanel = findEntryByTarget('automod:panel', safeCatalog);
    if (automodPanel !== null) {
      return { entry: automodPanel, confidence: 0.95, method: 'control-phrase' };
    }
  }
  if (
    (tokensToCheck.includes('antiraid') ||
      (tokensToCheck.includes('anti') && tokensToCheck.includes('raid'))) &&
    tokensToCheck.includes('panel')
  ) {
    const antiraidPanel = findEntryByTarget('antiraid:panel', safeCatalog);
    if (antiraidPanel !== null) {
      return { entry: antiraidPanel, confidence: 0.95, method: 'control-phrase' };
    }
  }

  // check channel management phrases before single-token synonyms so "delete ... channel" does not map to "clear"
  const mentionsChannel =
    tokensToCheck.includes('channel') ||
    tokensToCheck.includes('vc') ||
    tokensToCheck.includes('category');
  if (mentionsChannel) {
    if (
      tokensToCheck.some((t) => t === 'delete' || t === 'remove' || t === 'del' || t === 'destroy' || t === 'drop')
    ) {
      const channelDelete = findEntryByTarget('slash:channel:delete', safeCatalog);
      if (channelDelete !== null) {
        return { entry: channelDelete, confidence: 0.95, method: 'channel-phrase' };
      }
    }
    if (
      tokensToCheck.some((t) => t === 'create' || t === 'make' || t === 'add' || t === 'new')
    ) {
      const channelCreate = findEntryByTarget('slash:channel:create', safeCatalog);
      if (channelCreate !== null) {
        return { entry: channelCreate, confidence: 0.95, method: 'channel-phrase' };
      }
    }
    if (tokensToCheck.some((t) => t === 'unlock' || t === 'unfreeze')) {
      const channelUnlock = findEntryByTarget('slash:channel:unlock', safeCatalog);
      if (channelUnlock !== null) {
        return { entry: channelUnlock, confidence: 0.93, method: 'channel-phrase' };
      }
    }
    if (tokensToCheck.some((t) => t === 'lock' || t === 'freeze')) {
      const channelLock = findEntryByTarget('slash:channel:lock', safeCatalog);
      if (channelLock !== null) {
        return { entry: channelLock, confidence: 0.93, method: 'channel-phrase' };
      }
    }
  }

  // check two-token and single-token exact/synonym matches in natural language
  for (let i = 0; i < tokensToCheck.length; i++) {
    const token = tokensToCheck[i] ?? '';
    if (token.length === 0) continue;

    const nextToken = tokensToCheck[i + 1] ?? '';
    if (nextToken.length > 0) {
      const twoWordMatch = safeCatalog.find(
        (entry) =>
          entry.subcommand !== undefined &&
          entry.name.toLowerCase() === token &&
          entry.subcommand.toLowerCase() === nextToken,
      );
      if (twoWordMatch !== undefined) {
        return { entry: twoWordMatch, confidence: 0.92, method: 'token-pair' };
      }

      const combinedSynonym: string | undefined = SEMANTIC_SYNONYMS[`${token}${nextToken}`];
      if (combinedSynonym !== undefined) {
        const matched = findEntryByTarget(combinedSynonym, safeCatalog);
        if (matched !== null) {
          return { entry: matched, confidence: 0.88, method: 'synonym-pair' };
        }
      }
    }

    const tokenDirect = findEntryByTarget(token, safeCatalog);
    if (tokenDirect !== null && token.length >= 2) {
      return { entry: tokenDirect, confidence: 0.86, method: 'token-exact' };
    }

    const tokenSynonym: string | undefined = SEMANTIC_SYNONYMS[token];
    if (tokenSynonym !== undefined) {
      const matched = findEntryByTarget(tokenSynonym, safeCatalog);
      if (matched !== null) {
        return { entry: matched, confidence: 0.84, method: 'token-synonym' };
      }
    }
  }

  // phase 6: composite string similarity across all catalog entries
  let bestMatch: FuzzyCommandMatch | null = null;
  for (const entry of safeCatalog) {
    let bestScore = scoreStringPair(inputLower, entry.name.toLowerCase());

    if (entry.subcommand !== undefined) {
      const pairScore = scoreStringPair(
        inputLower,
        `${entry.name} ${entry.subcommand}`.toLowerCase(),
      );
      if (pairScore > bestScore) bestScore = pairScore;
    }

    for (const alias of entry.aliases) {
      const aliasScore = scoreStringPair(inputLower, alias.toLowerCase());
      if (aliasScore > bestScore) bestScore = aliasScore;
    }

    for (const token of tokensToCheck) {
      const tokenScore = scoreStringPair(token, entry.name.toLowerCase());
      if (tokenScore > bestScore) bestScore = tokenScore;
      if (entry.subcommand !== undefined) {
        const subScore = scoreStringPair(token, entry.subcommand.toLowerCase()) * 0.92;
        if (subScore > bestScore) bestScore = subScore;
      }
    }

    const descLower = entry.description.toLowerCase();
    let descHits = 0;
    for (const token of tokensToCheck) {
      if (token.length >= 3 && descLower.includes(token)) {
        descHits++;
      }
    }
    if (descHits > 0 && tokensToCheck.length > 0) {
      const descBoost = Math.min(0.2, (descHits / tokensToCheck.length) * 0.2);
      bestScore = Math.min(1, bestScore + descBoost);
    }

    if (bestMatch === null || bestScore > bestMatch.confidence) {
      bestMatch = {
        entry,
        confidence: Number(bestScore.toFixed(4)),
        method: bestScore >= 0.75 ? 'fuzzy-high' : 'fuzzy-low',
      };
    }
  }

  if (bestMatch === null || bestMatch.confidence < 0.35) {
    return null;
  }

  return bestMatch;
}

// returns top candidate commands with descriptions/options for focused llm disambiguation
export function findCommandCandidates(
  input: string,
  catalog: CommandCatalogEntry[],
  limit = 8,
): CommandCandidateMatch[] {
  const safeCatalog = catalog.filter(
    (entry) => !isOperatorOnlyCommandName(entry.name, entry.aliases),
  );
  if (safeCatalog.length === 0) return [];

  const inputLower = input.toLowerCase().trim();
  if (inputLower.length === 0) return [];

  const rawTokens = tokenizeInput(inputLower);
  const meaningfulTokens = rawTokens.filter((token) => !STOP_WORDS.has(token));
  const tokensToCheck = meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens;
  if (tokensToCheck.length === 0) return [];

  const scored: CommandCandidateMatch[] = [];

  for (const entry of safeCatalog) {
    const descLower = entry.description.toLowerCase();
    const idLower = entry.id.toLowerCase();
    const nameLower = entry.name.toLowerCase();
    const subLower = (entry.subcommand ?? '').toLowerCase();
    const aliasLowers = entry.aliases.map((a) => a.toLowerCase());

    let totalTokenScore = 0;
    let maxTokenScore = 0;
    let hits = 0;

    for (const token of tokensToCheck) {
      if (token.length < 2) continue;

      let tokenScore = 0;
      const synonymTarget = SEMANTIC_SYNONYMS[token];
      if (
        synonymTarget !== undefined &&
        (idLower === synonymTarget.toLowerCase() || nameLower === synonymTarget.toLowerCase())
      ) {
        tokenScore = 0.92;
      }

      if (nameLower === token || subLower === token || aliasLowers.includes(token)) {
        tokenScore = Math.max(tokenScore, 1.0);
      } else {
        tokenScore = Math.max(
          tokenScore,
          scoreStringPair(token, nameLower),
          subLower.length > 0 ? scoreStringPair(token, subLower) : 0,
        );
        for (const alias of aliasLowers) {
          tokenScore = Math.max(tokenScore, scoreStringPair(token, alias));
        }
      }

      if (descLower.includes(token)) {
        tokenScore = Math.max(tokenScore, 0.68);
      }

      if (tokenScore >= 0.6) {
        hits += 1;
        totalTokenScore += tokenScore;
        if (tokenScore > maxTokenScore) {
          maxTokenScore = tokenScore;
        }
      }
    }

    if (hits > 0) {
      const avgHitScore = Math.min(1, totalTokenScore / Math.max(1, Math.min(tokensToCheck.length, 3)));
      const combinedScore = Number((maxTokenScore * 0.7 + avgHitScore * 0.3).toFixed(4));
      if (combinedScore >= 0.45) {
        scored.push({ entry, score: combinedScore });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
