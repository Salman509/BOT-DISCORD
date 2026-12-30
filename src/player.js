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
import {
  createAudioStream,
  deletePreloadedFile,
  preloadTrack,
} from "./youtube.js";

const IDLE_DISCONNECT_MS = 3 * 60 * 1000; // 3 menit
const PRELOAD_DELAY_MS = 2_000; // mulai preload lagu berikutnya 2 detik setelah lagu sekarang mulai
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
    this.preloadTimer = null;
    this.activePreload = null; // { track, cancel }
    this.skipNextLoop = false;
    this.isTransitioning = false;
    this.playSessionId = 0;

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

  clearPreload() {
    if (this.preloadTimer) {
      clearTimeout(this.preloadTimer);
      this.preloadTimer = null;
    }
    if (this.activePreload) {
      const cancel = this.activePreload.cancel;
      this.activePreload = null;
      cancel();
    }
  }

  cleanupAllPreloadedFiles() {
    this.clearPreload();
    if (this.current) {
      deletePreloadedFile(this.current).catch(() => {});
    }
    for (const track of this.queue) {
      deletePreloadedFile(track).catch(() => {});
    }
  }

  schedulePreloadNext() {
    const nextTrack = this.queue[0];
    if (!nextTrack || nextTrack.preloadedFile) return;
    if (this.activePreload?.track === nextTrack) return;

    this.clearPreload();
    this.preloadTimer = setTimeout(() => {
      this.preloadTimer = null;
      const targetTrack = this.queue[0];
      if (!targetTrack || targetTrack.preloadedFile) return;
      const job = preloadTrack(targetTrack);
      this.activePreload = { track: targetTrack, cancel: job.cancel };
      job.promise.finally(() => {
        if (this.activePreload?.track === targetTrack) {
          this.activePreload = null;
        }
      });
    }, PRELOAD_DELAY_MS);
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
      this.connection.state.status === VoiceConnectionStatus.Ready
    ) {
      return;
    }

    const maxAttempts = 2;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.connection) {
        try {
          if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
            this.connection.destroy();
          }
        } catch {
          // Ignore
        }
        this.connection = null;
        this.voiceChannelId = null;
      }

      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: voiceChannel.guild.id,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: true,
      });

      this.connection = connection;
      this.voiceChannelId = voiceChannel.id;

      connection.on("error", (err) => {
        console.error(`[Voice ${this.guildId}] Error:`, err.message);
      });

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          if (this.connection === connection) {
            this.destroy();
          }
        }
      });

      connection.on(VoiceConnectionStatus.Destroyed, () => {
        if (this.connection === connection) {
          this.cleanupStream();
          this.cleanupAllPreloadedFiles();
          this.clearIdleTimer();
        }
      });

      try {
        const timeoutMs = attempt === 1 ? 6_000 : 12_000;
        await entersState(connection, VoiceConnectionStatus.Ready, timeoutMs);
        connection.subscribe(this.audioPlayer);
        return;
      } catch (err) {
        const stuckStatus = connection.state.status;
        console.warn(
          `[Voice ${this.guildId}] Percobaan ${attempt}/${maxAttempts} gagal (status: ${stuckStatus}): ${err.message}`,
        );
        lastError = new Error(
          `Gagal terhubung ke voice channel (timeout di status "${stuckStatus}"). Cek koneksi internet/WiFi HP lalu coba lagi.`,
        );
        try {
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
            connection.destroy();
          }
        } catch {
          // Ignore
        }
        this.connection = null;
        this.voiceChannelId = null;
      }
    }

    throw lastError;
  }

  async enqueue(tracks) {
    this.clearIdleTimer();
    this.queue.push(...tracks);

    const isIdle =
      this.audioPlayer.state.status === AudioPlayerStatus.Idle &&
      !this.current &&
      !this.isTransitioning;
    if (isIdle) {
      await this.playNext();
    } else {
      this.schedulePreloadNext();
    }
  }

  async playNext() {
    if (this.isTransitioning) return;
    this.isTransitioning = true;
    const sessionId = ++this.playSessionId;

    try {
      this.cleanupStream();

      const previousTrack = this.current;
      if (!this.skipNextLoop && previousTrack) {
        if (this.loopMode === "track") {
          this.queue.unshift(previousTrack);
        } else if (this.loopMode === "queue") {
          deletePreloadedFile(previousTrack).catch(() => {});
          this.queue.push(previousTrack);
        } else {
          deletePreloadedFile(previousTrack).catch(() => {});
        }
      } else if (previousTrack) {
        deletePreloadedFile(previousTrack).catch(() => {});
      }
      this.skipNextLoop = false;

      const nextTrack = this.queue.shift();
      if (!nextTrack) {
        this.current = null;
        this.clearPreload();
        this.scheduleIdleDisconnect();
        return;
      }

      // Jika preload untuk nextTrack masih setengah jalan, hentikan agar langsung stream live
      if (this.activePreload?.track === nextTrack && !nextTrack.preloadedFile) {
        this.clearPreload();
      }

      this.current = nextTrack;
      this.clearIdleTimer();

      const { stream, inputType, cleanup } = await createAudioStream(nextTrack, {
        keepPreloadedFile: this.loopMode === "track",
      });

      // Jika user sempat !skip / !stop / !leave selama proses loading, batalkan stream ini
      if (sessionId !== this.playSessionId) {
        cleanup();
        return;
      }

      this.activeCleanup = cleanup;

      const resource = createAudioResource(stream, {
        inputType,
      });

      this.audioPlayer.play(resource);

      if (this.textChannel) {
        const embed = this.buildNowPlayingEmbed(nextTrack);
        await this.textChannel.send({ embeds: [embed] }).catch(() => {});
      }

      // Siapkan lagu berikutnya di background agar ganti lagu di playlist hampir instan
      this.schedulePreloadNext();
    } catch (error) {
      if (sessionId !== this.playSessionId) return;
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
      if (sessionId === this.playSessionId) {
        this.isTransitioning = false;
      }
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
    this.playSessionId++;
    this.isTransitioning = false;
    this.cleanupStream();
    if (this.audioPlayer.state.status === AudioPlayerStatus.Idle) {
      this.playNext().catch(() => {});
    } else {
      this.audioPlayer.stop(true);
    }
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
    this.playSessionId++;
    this.isTransitioning = false;
    this.cleanupAllPreloadedFiles();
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
    if (this.activePreload && this.activePreload.track !== this.queue[0]) {
      this.clearPreload();
    }
    this.schedulePreloadNext();
  }

  cycleLoop() {
    const order = ["off", "track", "queue"];
    const idx = order.indexOf(this.loopMode);
    this.loopMode = order[(idx + 1) % order.length];
    return this.loopMode;
  }

  destroy() {
    this.playSessionId++;
    this.isTransitioning = false;
    this.cleanupAllPreloadedFiles();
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
