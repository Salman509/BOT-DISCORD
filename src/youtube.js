import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamType } from '@discordjs/voice';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function getYtDlpPath() {
  const binaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const localPath = resolve(__dirname, '..', 'bin', binaryName);
  if (existsSync(localPath)) {
    return localPath;
  }
  return 'yt-dlp';
}

export function isHttpUrl(input) {
  return /^https?:\/\//i.test((input || '').trim());
}

function getJsRuntimeArgs() {
  // Pass Node.js path + remote EJS solver + IPv4 agar tidak kena YouTube HTTP 403 (terutama di Termux/Linux)
  const args = [
    '--js-runtimes',
    `node:${process.execPath}`,
    '--remote-components',
    'ejs:github',
    '--force-ipv4',
  ];
  if (process.env.YTDLP_COOKIES_FILE?.trim()) {
    args.push('--cookies', process.env.YTDLP_COOKIES_FILE.trim());
  }
  return args;
}

function runYtDlpJson(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(getYtDlpPath(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      reject(
        new Error(
          `Gagal menjalankan yt-dlp (${err.message}). Jalankan "npm run update-ytdlp" terlebih dahulu.`
        )
      );
    });

    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `yt-dlp keluar dengan kode ${code}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout));
      } catch (parseErr) {
        reject(new Error(`Gagal mem-parsing output yt-dlp: ${parseErr.message}`));
      }
    });
  });
}

export async function resolveQueryOrUrl(input, { maxTracks = 50 } = {}) {
  const trimmed = input.trim();
  const isUrl = isHttpUrl(trimmed);
  const target = isUrl ? trimmed : `ytsearch1:${trimmed}`;

  const data = await runYtDlpJson([
    ...getJsRuntimeArgs(),
    '--dump-single-json',
    '--flat-playlist',
    '--no-warnings',
    '--skip-download',
    target,
  ]);

  // Playlist or search result list
  if (Array.isArray(data.entries)) {
    const validEntries = data.entries.filter(Boolean).slice(0, maxTracks);
    if (validEntries.length === 0) {
      throw new Error('Lagu tidak ditemukan.');
    }

    const isSearch = !isUrl;
    const entriesToUse = isSearch ? [validEntries[0]] : validEntries;

    const tracks = entriesToUse.map((entry) => {
      const webpageUrl =
        entry.webpage_url ||
        entry.url ||
        (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : null);

      return {
        title: entry.title || 'Unknown Track',
        artist: entry.uploader || entry.channel || '',
        durationMs: entry.duration ? Math.round(entry.duration * 1000) : 0,
        spotifyUrl: null,
        audioSourceUrl: webpageUrl,
        thumbnail: entry.thumbnail || entry.thumbnails?.[0]?.url || null,
        searchQuery: entry.title || trimmed,
        source: 'youtube',
      };
    });

    return {
      kind: !isSearch && tracks.length > 1 ? 'playlist' : 'track',
      title: data.title || tracks[0].title,
      url: isUrl ? trimmed : tracks[0].audioSourceUrl,
      thumbnail: tracks[0].thumbnail,
      tracks,
    };
  }

  const track = {
    title: data.title || 'Unknown Track',
    artist: data.uploader || data.channel || '',
    durationMs: data.duration ? Math.round(data.duration * 1000) : 0,
    spotifyUrl: null,
    audioSourceUrl: data.webpage_url || trimmed,
    thumbnail: data.thumbnail || data.thumbnails?.[0]?.url || null,
    searchQuery: data.title || trimmed,
    source: 'youtube',
  };

  return {
    kind: 'track',
    title: track.title,
    url: track.audioSourceUrl,
    thumbnail: track.thumbnail,
    tracks: [track],
  };
}

function safeKill(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    // Ignore already-exited process errors
  }
}

export function createAudioStream(track) {
  const target = track.audioSourceUrl || `ytsearch1:${track.searchQuery}`;

  const ytdlp = spawn(
    getYtDlpPath(),
    [
      ...getJsRuntimeArgs(),
      '-f',
      'bestaudio/best',
      '--no-playlist',
      '--no-warnings',
      '--quiet',
      '--no-progress',
      '-o',
      '-',
      target,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vn',
      '-c:a',
      'libopus',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-f',
      'ogg',
      'pipe:1',
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  let ytdlpStderr = '';
  let ffmpegStderr = '';
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      ytdlp.stdout.unpipe(ffmpeg.stdin);
    } catch {
      // Ignore
    }
    try {
      ffmpeg.stdin.end();
    } catch {
      // Ignore
    }
    safeKill(ytdlp);
    safeKill(ffmpeg);
  };

  ytdlp.stderr.on('data', (chunk) => {
    ytdlpStderr += chunk.toString('utf8');
  });

  ffmpeg.stderr.on('data', (chunk) => {
    ffmpegStderr += chunk.toString('utf8');
  });

  // Prevent unhandled EPIPE errors when skipping or stopping mid-stream
  ytdlp.stdout.on('error', () => {});
  ffmpeg.stdin.on('error', () => {});

  ytdlp.stdout.pipe(ffmpeg.stdin);

  ytdlp.on('error', (err) => {
    ffmpeg.stdout.destroy(new Error(`Gagal menjalankan yt-dlp: ${err.message}`));
    cleanup();
  });

  ffmpeg.on('error', (err) => {
    ffmpeg.stdout.destroy(new Error(`Gagal menjalankan FFmpeg: ${err.message}`));
    cleanup();
  });

  ytdlp.on('close', (code) => {
    if (!cleanedUp && code !== 0 && code !== null) {
      const detail = ytdlpStderr.trim() || `yt-dlp exit code ${code}`;
      ffmpeg.stdout.destroy(new Error(`Gagal mengambil audio: ${detail}`));
      cleanup();
    }
  });

  ffmpeg.on('close', (code) => {
    if (!cleanedUp && code !== 0 && code !== null && ffmpegStderr.trim()) {
      console.warn('[FFmpeg warning]', ffmpegStderr.trim());
    }
    cleanup();
  });

  return {
    stream: ffmpeg.stdout,
    inputType: StreamType.OggOpus,
    cleanup,
  };
}
