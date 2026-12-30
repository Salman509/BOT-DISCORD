import dotenv from 'dotenv';
import {
  ActivityType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
} from 'discord.js';
import { MusicManager, formatDuration } from './player.js';
import { isSpotifyUrl, resolveSpotify } from './spotify.js';
import { resolveQueryOrUrl } from './youtube.js';

// override: true agar PREFIX di .env tidak tertimpa variabel sistem PREFIX milik Termux
dotenv.config({ override: true });

const TOKEN = process.env.DISCORD_TOKEN?.trim();
const envPrefix = process.env.BOT_PREFIX?.trim() || process.env.PREFIX?.trim();
const PREFIX =
  envPrefix && !envPrefix.includes('/com.termux/') && !envPrefix.startsWith('/data/')
    ? envPrefix
    : '!';
const MAX_PLAYLIST_TRACKS = Math.max(1, Number(process.env.MAX_PLAYLIST_TRACKS) || 50);
const SPOTIFY_GREEN = 0x1db954;

if (!TOKEN || TOKEN === 'masukkan_token_bot_discord_kamu_di_sini') {
  console.error('❌ DISCORD_TOKEN belum diisi di file .env!');
  console.error('   Buka file .env lalu ganti nilainya dengan token bot dari Discord Developer Portal.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  presence: {
    status: 'online',
    activities: [
      {
        name: `${PREFIX}help`,
        type: ActivityType.Listening,
      },
    ],
  },
});

const music = new MusicManager();

function ensureSameVoiceChannel(message, player) {
  const userChannel = message.member?.voice?.channel;
  if (!userChannel) {
    message.reply('❌ Kamu harus masuk ke voice channel dulu!').catch(() => {});
    return null;
  }
  if (player?.voiceChannelId && player.voiceChannelId !== userChannel.id) {
    message
      .reply('❌ Kamu harus berada di voice channel yang sama dengan bot.')
      .catch(() => {});
    return null;
  }
  return userChannel;
}

async function handlePlay(message, rawQuery) {
  if (!rawQuery) {
    return message.reply(
      `❌ Kirim link Spotify (track/album/playlist), link YouTube, atau judul lagu!\nContoh: \`${PREFIX}play https://open.spotify.com/track/...\``
    );
  }

  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) {
    return message.reply('❌ Masuk ke voice channel dulu sebelum memutar lagu!');
  }

  const botMember = message.guild.members.me;
  const permissions = voiceChannel.permissionsFor(botMember);
  if (
    !permissions?.has(PermissionFlagsBits.Connect) ||
    !permissions?.has(PermissionFlagsBits.Speak)
  ) {
    return message.reply(
      '❌ Bot tidak punya izin **Connect** atau **Speak** di voice channel tersebut.'
    );
  }

  const existingPlayer = music.get(message.guild.id);
  if (
    existingPlayer?.voiceChannelId &&
    existingPlayer.voiceChannelId !== voiceChannel.id &&
    existingPlayer.current
  ) {
    return message.reply(
      `❌ Bot sedang memutar musik di voice channel lain. Pindah ke channel bot atau gunakan \`${PREFIX}stop\`.`
    );
  }

  const statusMsg = await message.reply('🔎 Mengambil informasi lagu...');
  const player = music.getOrCreate(message.guild.id);
  const wasAlreadyPlaying = Boolean(player.current || player.isTransitioning);

  try {
    const tPlay = Date.now();
    // Paralelkan koneksi ke voice channel + pengambilan info lagu agar lebih cepat
    const resolvePromise = (
      isSpotifyUrl(rawQuery)
        ? resolveSpotify(rawQuery, { maxTracks: MAX_PLAYLIST_TRACKS })
        : resolveQueryOrUrl(rawQuery, { maxTracks: MAX_PLAYLIST_TRACKS })
    ).then((res) => {
      console.log(`[Timing] Resolve link: ${Date.now() - tPlay}ms`);
      return res;
    });

    const connectPromise = player.connect(voiceChannel, message.channel).then(() => {
      console.log(`[Timing] Voice connect: ${Date.now() - tPlay}ms`);
    });

    const [resolved] = await Promise.all([resolvePromise, connectPromise]);

    if (!resolved.tracks || resolved.tracks.length === 0) {
      if (!wasAlreadyPlaying && !player.current && player.queue.length === 0) {
        player.scheduleIdleDisconnect();
      }
      return statusMsg.edit('❌ Tidak ada lagu yang bisa diputar dari link tersebut.');
    }

    const tracks = resolved.tracks.map((t) => ({
      ...t,
      requestedBy: message.author.toString(),
    }));

    if (tracks.length > 1) {
      const embed = new EmbedBuilder()
        .setColor(SPOTIFY_GREEN)
        .setTitle(
          resolved.kind === 'album'
            ? '💿 Album Ditambahkan ke Antrean'
            : '📑 Playlist Ditambahkan ke Antrean'
        )
        .setDescription(
          resolved.url
            ? `**[${resolved.title}](${resolved.url})**\nBerhasil menambahkan **${tracks.length}** lagu ke antrean.`
            : `**${resolved.title}**\nBerhasil menambahkan **${tracks.length}** lagu ke antrean.`
        );
      if (resolved.thumbnail) embed.setThumbnail(resolved.thumbnail);
      await statusMsg.edit({ content: '', embeds: [embed] }).catch(() => {});
      await player.enqueue(tracks);
      return;
    }

    if (!wasAlreadyPlaying) {
      await statusMsg
        .edit(`⏳ Menyiapkan audio **${tracks[0].title}**...`)
        .catch(() => {});
    }

    await player.enqueue(tracks);

    const track = tracks[0];
    if (wasAlreadyPlaying) {
      const titleDisplay = track.artist ? `${track.title} — ${track.artist}` : track.title;
      const link = track.spotifyUrl || track.audioSourceUrl;
      const embed = new EmbedBuilder()
        .setColor(SPOTIFY_GREEN)
        .setTitle('➕ Ditambahkan ke Antrean')
        .setDescription(link ? `**[${titleDisplay}](${link})**` : `**${titleDisplay}**`)
        .addFields(
          { name: 'Posisi Antrean', value: `#${player.queue.length}`, inline: true },
          { name: 'Durasi', value: formatDuration(track.durationMs), inline: true }
        );
      if (track.thumbnail) embed.setThumbnail(track.thumbnail);
      return statusMsg.edit({ content: '', embeds: [embed] });
    }

    // Track immediately started playing and player sent the "Sedang Memutar" embed
    await statusMsg.delete().catch(() => {});
  } catch (error) {
    console.error('[!play error]', error);
    if (!wasAlreadyPlaying && !player.current && player.queue.length === 0) {
      player.scheduleIdleDisconnect();
    }
    return statusMsg.edit(`❌ Gagal memproses lagu: ${error.message}`);
  }
}

function handleQueue(message) {
  const player = music.get(message.guild.id);
  if (!player || (!player.current && player.queue.length === 0)) {
    return message.reply('📭 Antrean musik sedang kosong.');
  }

  const lines = [];
  if (player.current) {
    const cur = player.current;
    const label = cur.artist ? `${cur.title} — ${cur.artist}` : cur.title;
    lines.push(`**🎵 Sedang Diputar:**\n${label} \`[${formatDuration(cur.durationMs)}]\`\n`);
  }

  if (player.queue.length > 0) {
    lines.push('**📋 Antrean Selanjutnya:**');
    const preview = player.queue.slice(0, 15);
    preview.forEach((track, i) => {
      const label = track.artist ? `${track.title} — ${track.artist}` : track.title;
      lines.push(`\`${i + 1}.\` ${label} \`[${formatDuration(track.durationMs)}]\``);
    });
    if (player.queue.length > 15) {
      lines.push(`\n...dan **${player.queue.length - 15}** lagu lainnya.`);
    }
  } else {
    lines.push('_Tidak ada lagu lain di antrean._');
  }

  const embed = new EmbedBuilder()
    .setColor(SPOTIFY_GREEN)
    .setTitle(`🎶 Antrean Musik (${player.queue.length} menunggu)`)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `Mode Loop: ${player.loopMode === 'track' ? 'Lagu' : player.loopMode === 'queue' ? 'Antrean' : 'Mati'}`,
    });

  return message.reply({ embeds: [embed] });
}

function handleHelp(message) {
  const p = PREFIX;
  const embed = new EmbedBuilder()
    .setColor(SPOTIFY_GREEN)
    .setTitle('🎧 Daftar Perintah Bot Musik Spotify')
    .setDescription(
      [
        `\`${p}play <link spotify / youtube / judul>\` (alias \`${p}p\`) — Putar lagu, album, atau playlist Spotify`,
        `\`${p}skip\` (alias \`${p}s\`) — Lewati lagu yang sedang diputar`,
        `\`${p}pause\` — Jeda lagu`,
        `\`${p}resume\` (alias \`${p}r\`) — Lanjutkan lagu yang dijeda`,
        `\`${p}stop\` — Hentikan musik dan kosongkan antrean`,
        `\`${p}queue\` (alias \`${p}q\`) — Lihat daftar antrean`,
        `\`${p}np\` (alias \`${p}nowplaying\`) — Lihat lagu yang sedang diputar`,
        `\`${p}loop\` — Ganti mode loop (Mati → Lagu → Antrean)`,
        `\`${p}shuffle\` — Acak urutan antrean`,
        `\`${p}leave\` (alias \`${p}dc\`) — Keluarkan bot dari voice channel`,
        `\`${p}help\` — Tampilkan bantuan ini`,
      ].join('\n')
    )
    .setFooter({ text: 'Mendukung link Spotify Track, Album, Playlist, dan link pendek spotify.link' });

  return message.reply({ embeds: [embed] });
}

client.once(Events.ClientReady, (readyClient) => {
  const guildNames = readyClient.guilds.cache.map((g) => `${g.name} (${g.id})`).join(', ');
  console.log(`✅ Bot online sebagai ${readyClient.user.tag} (ID: ${readyClient.user.id})`);
  console.log(`🌐 Terhubung ke ${readyClient.guilds.cache.size} server: ${guildNames || '(belum ada server)'}`);
  console.log(`🎵 Prefix command: ${PREFIX} (contoh: ${PREFIX}play <link spotify>)`);
});

client.on(Events.Error, (err) => {
  console.error('❌ Discord Client Error:', err);
});

client.on(Events.ShardError, (err) => {
  console.error('❌ Discord Shard Error:', err);
});

client.on(Events.ShardDisconnect, (event, id) => {
  console.warn(`⚠️ Shard ${id} disconnected (code: ${event.code})`);
});

client.on(Events.ShardReconnecting, (id) => {
  console.log(`🔄 Shard ${id} reconnecting...`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.toLowerCase().startsWith(PREFIX.toLowerCase())) return;

  const withoutPrefix = message.content.slice(PREFIX.length).trim();
  if (!withoutPrefix) return;

  const [rawCmd, ...argParts] = withoutPrefix.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const query = argParts.join(' ').trim();

  const player = music.get(message.guild.id);

  switch (cmd) {
    case 'play':
    case 'p':
      await handlePlay(message, query);
      break;

    case 'skip':
    case 's': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || !player.skip()) {
        return message.reply('❌ Tidak ada lagu yang sedang diputar.');
      }
      await message.reply('⏭️ Melewati lagu...');
      break;
    }

    case 'pause': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || !player.pause()) {
        return message.reply('❌ Tidak ada lagu yang sedang diputar atau sudah dijeda.');
      }
      await message.reply('⏸️ Lagu dijeda.');
      break;
    }

    case 'resume':
    case 'r': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || !player.resume()) {
        return message.reply('❌ Lagu tidak sedang dijeda.');
      }
      await message.reply('▶️ Lagu dilanjutkan.');
      break;
    }

    case 'stop': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || (!player.current && player.queue.length === 0)) {
        return message.reply('❌ Tidak ada lagu yang sedang diputar.');
      }
      player.stop();
      await message.reply('⏹️ Musik dihentikan dan antrean dikosongkan.');
      break;
    }

    case 'queue':
    case 'q':
      await handleQueue(message);
      break;

    case 'np':
    case 'nowplaying': {
      if (!player?.current) {
        return message.reply('❌ Tidak ada lagu yang sedang diputar.');
      }
      await message.reply({ embeds: [player.buildNowPlayingEmbed(player.current)] });
      break;
    }

    case 'loop':
    case 'l': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || !player.current) {
        return message.reply('❌ Tidak ada lagu yang sedang diputar.');
      }
      const mode = player.cycleLoop();
      const label =
        mode === 'track' ? '🔂 Loop Lagu' : mode === 'queue' ? '🔁 Loop Antrean' : '➡️ Loop Mati';
      await message.reply(`Mode loop diubah menjadi: **${label}**`);
      break;
    }

    case 'shuffle': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player || player.queue.length < 2) {
        return message.reply('❌ Minimal butuh 2 lagu di antrean untuk mengacak.');
      }
      player.shuffle();
      await message.reply(`🔀 Mengacak **${player.queue.length}** lagu di antrean.`);
      break;
    }

    case 'leave':
    case 'dc':
    case 'disconnect': {
      if (!ensureSameVoiceChannel(message, player)) return;
      if (!player) {
        return message.reply('❌ Bot tidak sedang berada di voice channel.');
      }
      player.destroy();
      await message.reply('👋 Bot keluar dari voice channel.');
      break;
    }

    case 'help':
    case 'h':
      await handleHelp(message);
      break;

    default:
      break;
  }
});

// Leave automatically if bot is left alone in a voice channel
client.on(Events.VoiceStateUpdate, (oldState) => {
  const guildId = oldState.guild.id;
  const player = music.get(guildId);
  if (!player?.voiceChannelId) return;

  const channel = oldState.guild.channels.cache.get(player.voiceChannelId);
  if (!channel) return;

  const humanMembers = channel.members.filter((m) => !m.user.bot);
  if (humanMembers.size === 0) {
    player.stop();
    if (player.textChannel) {
      player.textChannel
        .send('👋 Semua anggota sudah keluar dari voice channel. Musik dihentikan.')
        .catch(() => {});
    }
    player.destroy();
  }
});

function gracefulShutdown() {
  console.log('\nMematikan bot...');
  for (const player of music.players.values()) {
    player.destroy();
  }
  client.destroy();
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

client.login(TOKEN).catch((err) => {
  console.error('❌ Gagal login ke Discord:', err.message);
  process.exit(1);
});
