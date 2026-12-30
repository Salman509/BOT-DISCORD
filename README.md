# Discord Spotify Music Bot

Bot musik Discord berbasis **Node.js** (`discord.js` v14 + `@discordjs/voice` v0.19 dengan dukungan DAVE E2EE + `yt-dlp` + `FFmpeg`) yang dapat memutar lagu dari **link Spotify** (track, album, playlist, maupun link pendek `spotify.link`), link YouTube, atau pencarian judul lagu.

## Fitur

- Putar langsung dari **link Spotify** (Track, Album, Playlist, termasuk format `/intl-id/...` dan `spotify.link`) **tanpa perlu Spotify API Key**
- Opsional mendukung `SPOTIFY_CLIENT_ID` & `SPOTIFY_CLIENT_SECRET` jika ingin memuat playlist > 100 lagu
- Mendukung link YouTube dan pencarian judul lagu langsung
- Protokol suara Discord terbaru (**DAVE E2EE** via `@snazzah/davey`)
- Sistem antrean (queue), skip, pause, resume, loop (track/queue), shuffle, dan auto-disconnect saat sepi

## Daftar Perintah

| Perintah | Alias | Fungsi |
|---|---|---|
| `!play <link/judul>` | `!p` | Putar lagu/album/playlist dari Spotify, YouTube, atau judul lagu |
| `!skip` | `!s` | Lewati lagu yang sedang diputar |
| `!pause` | - | Jeda lagu |
| `!resume` | `!r` | Lanjutkan lagu |
| `!stop` | - | Hentikan musik & hapus antrean |
| `!queue` | `!q` | Lihat antrean lagu |
| `!np` | `!nowplaying` | Lihat lagu yang sedang diputar |
| `!loop` | `!l` | Ubah mode loop (Mati → Lagu → Antrean) |
| `!shuffle` | - | Acak urutan antrean |
| `!leave` | `!dc` | Keluarkan bot dari voice channel |
| `!help` | `!h` | Tampilkan daftar perintah |

## Cara Setup & Menjalankan

### 1. Buat Bot di Discord Developer Portal
1. Buka https://discord.com/developers/applications lalu klik **New Application**.
2. Masuk ke menu **Bot**:
   - Klik **Reset Token** lalu salin token bot.
   - Scroll ke **Privileged Gateway Intents** lalu **aktifkan `MESSAGE CONTENT INTENT`** (wajib untuk prefix command `!play`) dan klik **Save Changes**.
3. Masuk ke menu **OAuth2 → URL Generator**:
   - Centang scope: `bot`
   - Centang permissions: `View Channels`, `Send Messages`, `Embed Links`, `Connect`, `Speak`
   - Buka link yang dihasilkan untuk mengundang bot ke server Discord kamu.

### 2. Konfigurasi `.env`
Salin `.env.example` menjadi `.env`, lalu isi `DISCORD_TOKEN`:

```env
DISCORD_TOKEN=TOKEN_BOT_DISCORD_KAMU
PREFIX=!
```

### 3. Jalankan Bot
```powershell
npm start
```

Jika suatu saat YouTube mengubah format dan audio gagal diambil, perbarui `yt-dlp` cukup dengan:
```powershell
npm run update-ytdlp
```
