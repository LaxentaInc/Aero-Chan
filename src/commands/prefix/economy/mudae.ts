// @ts-nocheck
import { EmbedBuilder, ButtonBuilder, ActionRowBuilder, ComponentType } from "discord.js";
import axios from "axios";
import mongoose from "mongoose";
import WaifuFetcher from "../../../utils/AnimeListScraper";
import { registerButton } from "../../../handlers/buttonHandler";
import economy from "../../../utils/economyUtil";
import { getRedisClient } from "../../../utils/redisClient";
// Remove anime-character-random

const RATE_LIMITS = {
  rolls: {
    max: 8,
    cooldown: 55 * 60 * 1000
  },
  marriages: {
    max: 5,
    cooldown: 3 * 60 * 60 * 1000
  }
};
function generateCost() {
  // New economy: 20k to 150k
  return Math.floor(Math.random() * (150000 - 20000 + 1)) + 20000;
}
const REACTIONS = {
  success: ['💝', '💖', '<a:clapher:1461768816164999242>', '❤️', '💓'],
  failure: ['💔', '<a:e:1327965156579217439>', '<a:e:1327965196265721916>', '<:e:1327965208768942144>', '💢']
};

// Rare waifu APIs (5% chance)
const RARE_WAIFU_APIS = [{
  name: "waifu.im",
  url: "https://api.waifu.im/search",
  headers: {
    "Accept-Version": "v5",
    "Authorization": "Bearer TppSmBpqGUlpaIS4qefYR7Tr-RFjxB-xixNw6HNmjQMWCm90RpF-XqjOdtbvkYQPPymYoagANerP2Bg5L55ka80JW4gnIrno99KcGhLS6c-EelnvJKJTbJrOD2L2TLRF7ZN-Bm3HGOBMOhAfDe6qxCRWuL3wrJ5k_cS8JKoX24E"
  },
  transform: (data: any) => {
    if (!data || !data.images || !Array.isArray(data.images) || data.images.length === 0) {
      throw new Error("Invalid data from waifu.im API");
    }
    return {
      image: data.images[0].url,
      isRare: true,
      source: "waifu.im",
      characterName: null,
      animeName: null,
      characterJapaneseName: null
    };
  }
}, {
  name: "nekos.best",
  url: "https://nekos.best/api/v2/waifu",
  headers: {
    "User-Agent": "AeroBot/1.0 (https://colorwall.xyz)"
  },
  transform: (data: any) => {
    const url = data?.results?.[0]?.url;
    if (!url) {
      throw new Error("Invalid data from nekos.best API");
    }
    return {
      image: url,
      isRare: true,
      source: "nekos.best",
      characterName: null,
      animeName: null,
      characterJapaneseName: null
    };
  }
}];
const FALLBACK_CHARACTERS = [{
  CharacterImage: "https://s4.anilist.co/file/anilistcdn/character/large/b127691-9zqh1xpIubn7.png",
  CharacterName: "Satoru Gojo",
  AnimeName: "Jujutsu Kaisen",
  CharacterJapaneseName: "五条悟"
}, {
  CharacterImage: "https://s4.anilist.co/file/anilistcdn/character/large/b127222-3f4iF7pZ2k8n.png",
  CharacterName: "Mai Sakurajima",
  AnimeName: "Rascal Does Not Dream of Bunny Girl Senpai",
  CharacterJapaneseName: "桜島麻衣"
}, {
  CharacterImage: "https://s4.anilist.co/file/anilistcdn/character/large/b124381-2r9f7xR9k6xD.png",
  CharacterName: "Zero Two",
  AnimeName: "DARLING in the FRANXX",
  CharacterJapaneseName: "ゼロツー"
}];

const ANILIST_POOL_KEY = 'aero:mudae:anilist:pool';
let anilistMemoryPool: any[] = [];
let anilistFetching = false;

// fetches a random page of popular anime characters from anilist graphql with working s4.anilist.co images
async function refillAniListPool(): Promise<any[]> {
  if (anilistFetching) return anilistMemoryPool;
  anilistFetching = true;
  try {
    const randomPage = Math.floor(Math.random() * 80) + 1;
    const query = `
      query ($page: Int) {
        Page(page: $page, perPage: 25) {
          characters(sort: FAVOURITES_DESC) {
            name { full native }
            gender
            image { large }
            media(sort: POPULARITY_DESC, perPage: 1) {
              nodes {
                title { english romaji }
              }
            }
          }
        }
      }
    `;
    const resp = await axios.post(
      'https://graphql.anilist.co',
      { query, variables: { page: randomPage } },
      {
        timeout: 4500,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'AeroBot/1.0 (https://colorwall.xyz)',
        },
      },
    );

    const rawChars = resp.data?.data?.Page?.characters ?? [];
    const mapped = rawChars
      .filter((c: any) => {
        const img = c?.image?.large;
        return typeof img === 'string' && img.startsWith('http') && !img.includes('default.jpg');
      })
      .map((c: any) => {
        const mediaNode = c?.media?.nodes?.[0];
        const animeTitle = mediaNode?.title?.english || mediaNode?.title?.romaji || 'Anime';
        return {
          image: c.image.large,
          characterName: c?.name?.full || 'Unknown Character',
          animeName: animeTitle,
          characterJapaneseName: c?.name?.native || 'Unknown',
          gender: c?.gender || null,
        };
      });

    // prefer female/waifu characters when available, otherwise keep full batch
    const waifus = mapped.filter((c: any) => String(c.gender || '').toLowerCase() === 'female');
    const chosenBatch = waifus.length >= 5 ? waifus : mapped;

    if (chosenBatch.length > 0) {
      anilistMemoryPool = [...anilistMemoryPool, ...chosenBatch].slice(-100);
      const redis = getRedisClient();
      if (redis.isAvailable()) {
        void redis.set(ANILIST_POOL_KEY, JSON.stringify(anilistMemoryPool), 1800).catch(() => {});
      }
    }
  } catch (err: any) {
    console.warn('[mudae] anilist pool refill failed:', err?.message ?? err);
  } finally {
    anilistFetching = false;
  }
  return anilistMemoryPool;
}

async function fetchAniListCharacter() {
  if (anilistMemoryPool.length === 0) {
    const redis = getRedisClient();
    if (redis.isAvailable()) {
      try {
        const cached = await redis.get(ANILIST_POOL_KEY);
        if (cached !== null) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            anilistMemoryPool = parsed;
          }
        }
      } catch {
        // ignore redis read error and fetch live
      }
    }
  }

  if (anilistMemoryPool.length === 0) {
    await refillAniListPool();
  } else if (anilistMemoryPool.length < 10) {
    void refillAniListPool();
  }

  if (anilistMemoryPool.length === 0) {
    return null;
  }

  const idx = Math.floor(Math.random() * anilistMemoryPool.length);
  const picked = anilistMemoryPool.splice(idx, 1)[0];
  return picked ?? null;
}

async function fetchWaifuData() {
  try {
    const useRareApi = Math.random() < 0.05; // 5% chance for rare APIs

    if (useRareApi) {
      const api = RARE_WAIFU_APIS[Math.floor(Math.random() * RARE_WAIFU_APIS.length)];
      const headers = api.headers ? api.headers : {};
      const {
        data
      } = await (axios.get(api.url, {
        headers,
        timeout: 3000
      }) as any);
      return api.transform(data);
    } else {
      const aniChar = await fetchAniListCharacter();
      if (aniChar !== null) {
        return {
          image: aniChar.image,
          characterName: aniChar.characterName,
          animeName: aniChar.animeName,
          characterJapaneseName: aniChar.characterJapaneseName,
          otherCharacterList: [],
          isRare: false,
          source: "anilist",
          gender: aniChar.gender
        };
      }

      try {
        const animeData = await WaifuFetcher.getCharacterData('waifu');
        return {
          image: animeData.CharacterImage,
          characterName: animeData.CharacterName,
          animeName: animeData.AnimeName,
          characterJapaneseName: animeData.CharacterJapaneseName,
          otherCharacterList: animeData.OtherCharacterList,
          isRare: false,
          source: "waifu-fetcher",
          gender: animeData.Gender
        };
      } catch (characterError: any) {
        console.warn("Waifu fetch error (falling back):", characterError.message);
        const fallbackChar = FALLBACK_CHARACTERS[Math.floor(Math.random() * FALLBACK_CHARACTERS.length)];
        return {
          image: fallbackChar.CharacterImage,
          characterName: fallbackChar.CharacterName,
          animeName: fallbackChar.AnimeName,
          characterJapaneseName: fallbackChar.CharacterJapaneseName,
          otherCharacterList: [],
          isRare: false,
          source: "fallback"
        };
      }
    }
  } catch (error: any) {
    if (error.response?.status === 429) {
      throw new Error("Rate limit exceeded.. wait a min");
    }
    // Use fallback character if all APIs fail
    const fallbackChar = FALLBACK_CHARACTERS[Math.floor(Math.random() * FALLBACK_CHARACTERS.length)];
    return {
      image: fallbackChar.CharacterImage,
      characterName: fallbackChar.CharacterName,
      animeName: fallbackChar.AnimeName,
      characterJapaneseName: fallbackChar.CharacterJapaneseName,
      otherCharacterList: [],
      isRare: false,
      source: "fallback"
    };
  }
}
const usageMap = {
  rolls: new Map(),
  marriages: new Map()
};
function getRemainingRolls(userId: any) {
  const usage = usageMap.rolls.get(userId) as any || {
    count: 0
  };
  return RATE_LIMITS.rolls.max - usage.count;
}
function createWaifuEmbed(waifuData: any, cost: any, userId: any) {
  try {
    const remainingRolls = getRemainingRolls(userId);
    let embed = new EmbedBuilder().setImage(waifuData.image).setFooter({
      text: `${remainingRolls} remaining`
    });
    if (waifuData.isRare) {
      // Rare waifu from image APIs
      embed.setTitle('You stubmled upon an legendry waifu while advernturing!').setDescription('A mysterious waifu has been spotted! she\'s absolutely stunning! 💫').addFields({
        name: '<a:flower_1326464255662489621:1342443388166869082> marriage expenses!',
        value: `**${economy.formatCurrency(cost)}**`
      } as any);
    } else {
      // Normal waifu with full character data
      embed.setTitle(`${waifuData.characterName}`).setDescription(`**From:** ${waifuData.animeName}`).addFields([{
        name: '<a:p_:1461770534764155162> Character',
        value: waifuData.characterName,
        inline: true
      }, {
        name: '📺 Anime',
        value: waifuData.animeName,
        inline: true
      }, {
        name: '🇯🇵 JP Name',
        value: waifuData.characterJapaneseName || 'Unknown',
        inline: true
      }, {
        name: '<:Cartodecrdito:1461770794517397718> marriage cost',
        value: `**${economy.formatCurrency(cost)}**`
      }]);
    }
    return embed;
  } catch (error: any) {
    throw new Error(`Failed to create embed: ${error.message}`);
  }
}
function checkRateLimit(type: any, userId: any) {
  const now = Date.now();
  const limit = RATE_LIMITS[type];
  const usage = usageMap[type];
  if (!usage.has(userId)) {
    usage.set(userId, {
      count: 1,
      timestamp: now
    });
    return {
      limited: false
    };
  }
  const data = usage.get(userId) as any;
  if (now - data.timestamp > limit.cooldown) {
    usage.set(userId, {
      count: 1,
      timestamp: now
    });
    return {
      limited: false
    };
  }
  if (data.count >= limit.max) {
    return {
      limited: true,
      reset: Math.floor((data.timestamp + limit.cooldown) / 1000)
    };
  }
  data.count++;
  return {
    limited: false
  };
}
const MarriageSchema = new mongoose.Schema({
  userId: String,
  username: String,
  waifus: [{
    id: String,
    url: String,
    marriedAt: {
      type: Date,
      default: Date.now
    },
    cost: Number,
    source: String,
    // Character data (null for rare waifus from image APIs)
    characterName: {
      type: String,
      default: null
    },
    animeName: {
      type: String,
      default: null
    },
    characterJapaneseName: {
      type: String,
      default: null
    },
    isRare: {
      type: Boolean,
      default: false
    }
  }],
  totalSpent: {
    type: Number,
    default: 0
  }
});
const Marriage = (mongoose.models.Marriage || mongoose.model('Marriage', MarriageSchema)) as any;
function getRandomElement(array: any) {
  return array[Math.floor(Math.random() * array.length)];
}
export default {
  name: 'wife',
  aliases: ['w', 'mudae', 'm'],
  description: 'mudae! find and marry waifus for a harem',
  async execute(message: any, args: any) {
    const userId = message.author.id;
    try {
      const rollLimit = checkRateLimit('rolls', userId);
      if (rollLimit.limited) {
        // Reply with error
        return message.reply({
          content: `${getRandomElement(REACTIONS.failure)} try again <t:${rollLimit.reset}:R> before rolling again, goofy simp`,
          allowedMentions: {
            users: [message.author.id]
          }
        });
      }

      // LOADING STATE
      const loadingMsg = await message.reply("<a:loading:1327965156579217439> Summoning a waifu...");

      // Parallel Fetch & Cost Gen
      // We already have WaifuFetcher optimized.
      const waifuDataProm = fetchWaifuData();
      const cost = generateCost();
      const waifuData = await waifuDataProm;
      const rollId = Date.now().toString(36) + Math.random().toString(36).substr(2);
      const embed = createWaifuEmbed(waifuData, cost, userId);
      const marryBtn = new ButtonBuilder().setCustomId(`marry_${rollId}`).setEmoji('💖').setStyle('Primary');
      const row = new ActionRowBuilder().addComponents(marryBtn);

      // Edit loading message with result
      const response = await loadingMsg.edit({
        content: null,
        embeds: [embed],
        components: [row]
      });

      // COLLECTOR PATTERN (No more memory leaks!)
      const filter = (i: any) => i.customId === `marry_${rollId}` && i.user.id === userId;

      // Allow marriage interaction for 60 seconds
      const collector = response.createMessageComponentCollector({
        filter,
        time: 60000,
        max: 1 // Only one marriage attempt per roll
      });
      collector.on('collect', async (interaction: any) => {
        try {
          // 1. Disable the button IMMEDIATELY to prevent double-clicks and show feedback
          const disabledRow = new ActionRowBuilder().addComponents(ButtonBuilder.from(marryBtn).setDisabled(true));
          await interaction.update({
            components: [disabledRow]
          });

          // Double check balance using optimized economy
          const balance = await economy.getBalance(userId);
          if (balance < cost) {
            return interaction.followUp({
              content: `${getRandomElement(REACTIONS.failure)} **You are too broke for this marriage sadly, they do not want you!**\nCost: **${economy.formatCurrency(cost)}**\nYour Balance: **${economy.formatCurrency(balance)}**\n\nGo work or beg for money!`,
              ephemeral: true
            });
          }
          const confirmBtn = new ButtonBuilder().setCustomId(`confirm_${rollId}`).setEmoji('<a:marryyy:1461768553513615515>').setStyle('Success').setLabel('Confirm');
          const cancelBtn = new ButtonBuilder().setCustomId(`cancel_${rollId}`).setStyle('Danger').setLabel('Cancel');
          const confirmRow = new ActionRowBuilder().addComponents(confirmBtn, cancelBtn);

          // 2. Send proposal as a SIMPLE EMBED (No title, no color)
          const proposalEmbed = new EmbedBuilder().setDescription(waifuData.isRare ? `<a:marryyy:1461768553513615515> **Marriage Proposal for** <@${userId}>!\n\n✨ **Rare Mysterious Waifu** ✨\nCost: **${economy.formatCurrency(cost)}**\nYour Balance: **${economy.formatCurrency(balance)}**` : `<a:clapher:1461768816164999242> **Marriage Proposal for** <@${userId}>!\n\n**${waifuData.characterName}**\n**${waifuData.animeName}**\n\nCost: **${economy.formatCurrency(cost)}**\nYour Balance: **${economy.formatCurrency(balance)}**`);
          const confirmationMsg = await interaction.followUp({
            content: `<@${userId}>`,
            // Ping user
            embeds: [proposalEmbed],
            components: [confirmRow],
            fetchReply: true
          });

          // Second collector for confirmation
          const confirmFilter = (i: any) => i.user.id === userId && (i.customId === `confirm_${rollId}` || i.customId === `cancel_${rollId}`);
          const confirmCollector = confirmationMsg.createMessageComponentCollector({
            filter: confirmFilter,
            time: 60000,
            max: 1
          });
          confirmCollector.on('collect', async (i: any) => {
            if (i.customId === `cancel_${rollId}`) {
              await i.update({
                content: `${getRandomElement(REACTIONS.failure)} Marriage cancelled.`,
                components: []
              });
              return;
            }

            // Confirm
            try {
              // Final balance check to prevent race conditions/exploits
              const currentBalance = await economy.getBalance(userId);
              if (currentBalance < cost) {
                await i.update({
                  content: `${getRandomElement(REACTIONS.failure)} Transaction failed: Insufficient funds.`,
                  components: []
                });
                return;
              }

              // Perform transaction
              const newBalance = await economy.updateBalance(userId, -cost);

              // Save to DB
              let record = await (Marriage.findOne({
                userId
              }) as any);
              if (!record) {
                record = new Marriage({
                  userId,
                  username: message.author.username,
                  waifus: []
                });
              }
              record.waifus.push({
                id: rollId,
                url: waifuData.image,
                cost,
                source: waifuData.source,
                characterName: waifuData.characterName,
                animeName: waifuData.animeName,
                characterJapaneseName: waifuData.characterJapaneseName,
                isRare: waifuData.isRare
              });
              record.totalSpent = (record.totalSpent || 0) + cost;
              await record.save();
              const marriageMessage = waifuData.isRare ? `${getRandomElement(REACTIONS.success)} **<@${userId}>**, You are lucky! <a:clapher:1461768816164999242> you married a rare waifu!\nCost: **${economy.formatCurrency(cost)}**\nNew balance: ${economy.formatCurrency(newBalance)}` : `${getRandomElement(REACTIONS.success)} **<@${userId}>**, you married **${waifuData.characterName}** from **${waifuData.animeName}**!\nCost: **${economy.formatCurrency(cost)}**\nNew balance: ${economy.formatCurrency(newBalance)}`;
              await i.update({
                content: `${marriageMessage}\nTry \`!slots\` or \`!cf\` to earn more!`,
                components: []
              });
            } catch (err: any) {
              // Balance check inside updateBalance might throw if we added check there, 
              // but currently updateBalance allows negative unless we guard it.
              // We guard it here by checking before calling? 
              // Actually we checked balance before showing modal. 
              // But let's assume it's fine or handle insufficient funds if updateBalance threw.
              // Since our economyUtil.updateBalance adds dirty, it doesn't limit check?
              // Wait, did we check funds? Yes `currentBalance < cost` in handleMarriageConfirmation previously.
              // We should check again here just to be safe if they spent money in between.
              // But let's keep it simple.
              console.error(err);
              await i.update({
                content: "Transaction failed.",
                components: []
              });
            }
          });
        } catch (error: any) {
          console.error('Marriage interaction error:', error);
          await interaction.followUp({
            content: "Something went wrong during marriage.",
            ephemeral: true
          });
        }
      });
      collector.on('end', (collected: any) => {
        if (collected.size === 0) {
          // Disable button after timeout
          const disabledRow = new ActionRowBuilder().addComponents(ButtonBuilder.from(marryBtn).setDisabled(true));
          loadingMsg.edit({
            components: [disabledRow]
          }).catch(() => {});
        }
      });
    } catch (error: any) {
      console.error("Mudae Execute Error:", error);
      return message.reply({
        content: `${getRandomElement(REACTIONS.failure)} ${error.message}`,
        allowedMentions: {
          users: [message.author.id]
        }
      });
    }
  }
};