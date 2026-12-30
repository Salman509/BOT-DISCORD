import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import { EmbedBuilder } from "discord.js";
import { createAudioStream } from "./youtube.js";

const IDLE_DISCONNECT_MS = 3 * 60 * 1000; // 3 menit
const SPOTIFY_GREEN = 0x1db954;

export function formatDuration(ms) {
  if (!ms || ms <= 0) return "Live / Tidak diketahui";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

class GuildMusicPlayer {
  constructor(guildId, onDestroy) {
    this.guildId = guildId;
    this.onDestroy = onDestroy;
    this.textChannel = null;
    this.voiceChannelId = null;
    this.connection = null;
    this.queue = [];
    this.current = null;
    this.loopMode = "off"; // 'off' | 'track' | 'queue'
    this.activeCleanup = null;
    this.idleTimer = null;
    this.skipNextLoop = false;
    this.isTransitioning = false;

    this.audioPlayer = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });

    this.audioPlayer.on(AudioPlayerStatus.Idle, () => {
      this.cleanupStream();
      this.playNext().catch((err) => {
        console.error(
          `[Player ${this.guildId}] Error saat lanjut ke lagu berikutnya:`,
          err,
        );
      });
    });

    this.audioPlayer.on("error", (error) => {
      console.error(
        `[Player ${this.guildId}] AudioPlayer error:`,
        error.message,
      );
      this.cleanupStream();
      if (this.textChannel) {
        this.textChannel
          .send(
            `⚠️ Gagal memutar **${this.current?.title || "lagu"}**: ${error.message}`,
          )
          .catch(() => {});
      }
      this.skipNextLoop = true;
      // AudioPlayer automatically transitions to Idle after an error, which invokes playNext()
      if (this.audioPlayer.state.status === AudioPlayerStatus.Idle) {
        this.playNext().catch(() => {});
      }
    });
  }

  cleanupStream() {
    if (this.activeCleanup) {
      const fn = this.activeCleanup;
      this.activeCleanup = null;
      fn();
    }
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleIdleDisconnect() {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.textChannel) {
        this.textChannel
          .send(
            "👋 Tidak ada lagu diputar selama 3 menit. Aku keluar dari voice channel.",
          )
          .catch(() => {});
      }
      this.destroy();
    }, IDLE_DISCONNECT_MS);
  }

  async connect(voiceChannel, textChannel) {
    this.textChannel = textChannel;
    this.clearIdleTimer();

    if (
      this.connection &&
      this.voiceChannelId === voiceChannel.id &&
      this.connection.state.status !== VoiceConnectionStatus.Destroyed
    ) {
      return;
    }

    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        // Ignore
      }
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    this.connection = connection;
    this.voiceChannelId = voiceChannel.id;

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        this.destroy();
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.cleanupStream();
      this.clearIdleTimer();
    });

    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    connection.subscribe(this.audioPlayer);
  }

  async enqueue(tracks) {
    this.clearIdleTimer();
    this.queue.push(...tracks);

    const isIdle =
      this.audioPlayer.state.status === AudioPlayerStatus.Idle && !this.current;
    if (isIdle) {
      await this.playNext();
    }
  }

  async playNext() {
    if (this.isTransitioning) return;
    this.isTransitioning = true;

    try {
      this.cleanupStream();

      if (!this.skipNextLoop && this.current) {
        if (this.loopMode === "track") {
          this.queue.unshift(this.current);
        } else if (this.loopMode === "queue") {
          this.queue.push(this.current);
        }
      }
      this.skipNextLoop = false;

      const nextTrack = this.queue.shift();
      if (!nextTrack) {
        this.current = null;
        this.scheduleIdleDisconnect();
        return;
      }

      this.current = nextTrack;
      this.clearIdleTimer();

      const { stream, inputType, cleanup } = createAudioStream(nextTrack);
      this.activeCleanup = cleanup;

      const resource = createAudioResource(stream, {
        inputType,
      });

      this.audioPlayer.play(resource);

      if (this.textChannel) {
        const embed = this.buildNowPlayingEmbed(nextTrack);
        await this.textChannel.send({ embeds: [embed] }).catch(() => {});
      }
    } catch (error) {
      console.error(`[Player ${this.guildId}] Gagal memulai stream:`, error);
      this.cleanupStream();
      if (this.textChannel) {
        await this.textChannel
          .send(
            `⚠️ Gagal memutar **${this.current?.title || "lagu"}**: ${error.message}`,
          )
          .catch(() => {});
      }
      this.skipNextLoop = true;
      this.isTransitioning = false;
      await this.playNext();
      return;
    } finally {
      this.isTransitioning = false;
    }
  }

  buildNowPlayingEmbed(track) {
    const titleDisplay = track.artist
      ? `${track.title} — ${track.artist}`
      : track.title;
    const link = track.spotifyUrl || track.audioSourceUrl;

    const embed = new EmbedBuilder()
      .setColor(SPOTIFY_GREEN)
      .setTitle("🎵 Sedang Memutar")
      .setDescription(
        link ? `**[${titleDisplay}](${link})**` : `**${titleDisplay}**`,
      )
      .addFields(
        {
          name: "Durasi",
          value: formatDuration(track.durationMs),
          inline: true,
        },
        { name: "Request", value: track.requestedBy || "-", inline: true },
        {
          name: "Loop",
          value:
            this.loopMode === "track"
              ? "🔂 Lagu"
              : this.loopMode === "queue"
                ? "🔁 Antrean"
                : "Mati",
          inline: true,
        },
      );

    if (track.thumbnail) {
      embed.setThumbnail(track.thumbnail);
    }

    return embed;
  }

  skip() {
    if (!this.current) return false;
    this.skipNextLoop = true;
    this.cleanupStream();
    this.audioPlayer.stop(true);
    return true;
  }

  pause() {
    if (this.audioPlayer.state.status !== AudioPlayerStatus.Playing)
      return false;
    return this.audioPlayer.pause();
  }

  resume() {
    if (this.audioPlayer.state.status !== AudioPlayerStatus.Paused)
      return false;
    return this.audioPlayer.unpause();
  }

  stop() {
    this.queue = [];
    this.current = null;
    this.skipNextLoop = true;
    this.cleanupStream();
    this.audioPlayer.stop(true);
    this.scheduleIdleDisconnect();
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
  }

  cycleLoop() {
    const order = ["off", "track", "queue"];
    const idx = order.indexOf(this.loopMode);
    this.loopMode = order[(idx + 1) % order.length];
    return this.loopMode;
  }

  destroy() {
    this.queue = [];
    this.current = null;
    this.cleanupStream();
    this.clearIdleTimer();
    try {
      this.audioPlayer.stop(true);
    } catch {
      // Ignore
    }
    if (this.connection) {
      try {
        if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
          this.connection.destroy();
        }
      } catch {
        // Ignore
      }
      this.connection = null;
    }
    this.voiceChannelId = null;
    this.onDestroy(this.guildId);
  }
}

export class MusicManager {
  constructor() {
    this.players = new Map();
  }

  get(guildId) {
    return this.players.get(guildId) || null;
  }

  getOrCreate(guildId) {
    let player = this.players.get(guildId);
    if (!player) {
      player = new GuildMusicPlayer(guildId, (id) => {
        this.players.delete(id);
      });
      this.players.set(guildId, player);
    }
    return player;
  }
}
