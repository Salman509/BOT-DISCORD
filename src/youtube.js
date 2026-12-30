import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { StreamType, demuxProbe } from '@discordjs/voice';

const __dirname = dirname(fileURLToPath(import.meta.url));
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Utamakan WebM Opus agar bisa langsung diputar Discord tanpa re-encode FFmpeg
const AUDIO_FORMAT = 'bestaudio[ext=webm][acodec=opus]/bestaudio/best';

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

function isSingleYouTubeVideoUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    if (parsed.searchParams.has('list')) return false;
    if (host === 'youtu.be' && parsed.pathname.length > 1) return true;
    if (
      (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') &&
      (parsed.pathname === '/watch' || parsed.pathname.startsWith('/shorts/'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function parseDurationTextToMs(text) {
  if (!text) return 0;
  const parts = text
    .trim()
    .split(':')
    .map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  let seconds = 0;
  for (const part of parts) {
    seconds = seconds * 60 + part;
  }
  return seconds * 1000;
}

function getBaseYtDlpArgs({ useRemoteEjs = false, fastClient = true } = {}) {
  const args = [
    '--js-runtimes',
    `node:${process.execPath}`,
    '--force-ipv4',
    '--no-warnings',
  ];

  // Lewati tv_samsung agar tidak kena jeda iklan "Sleeping 4.00 seconds" & download player ekstra
  if (fastClient) {
    args.push('--extractor-args', 'youtube:player_client=default,-tv_samsung');
  }

  // Hanya pakai remote EJS saat fallback atau jika diminta lewat env,
  // supaya tidak buang waktu cek GitHub di setiap lagu.
  if (useRemoteEjs || process.env.YTDLP_REMOTE_EJS === '1') {
    args.push('--remote-components', 'ejs:github');
  }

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

async function fastResolveYouTubeVideo(url) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
  const res = await fetch(oembedUrl, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) return null;

  const data = await res.json();
  const track = {
    title: data.title || 'YouTube Audio',
    artist: data.author_name || '',
    durationMs: 0,
    spotifyUrl: null,
    audioSourceUrl: url,
    thumbnail: data.thumbnail_url || null,
    searchQuery: data.title || url,
    source: 'youtube',
  };

  return {
    kind: 'track',
    title: track.title,
    url,
    thumbnail: track.thumbnail,
    tracks: [track],
  };
}

function findFirstVideoRenderer(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.videoRenderer?.videoId) return obj.videoRenderer;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findFirstVideoRenderer(item);
      if (found) return found;
    }
    return null;
  }
  for (const key of Object.keys(obj)) {
    const found = findFirstVideoRenderer(obj[key]);
    if (found) return found;
  }
  return null;
}

async function fastSearchYouTube(query) {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(searchUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) return null;

  const html = await res.text();
  const match =
    html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});<\/script>/) ||
    html.match(/window\["ytInitialData"\]\s*=\s*(\{[\s\S]*?\});/);
  if (!match) return null;

  const data = JSON.parse(match[1]);
  const video = findFirstVideoRenderer(data);
  if (!video?.videoId) return null;

  const title =
    video.title?.runs?.map((r) => r.text).join('') || video.title?.simpleText || query;
  const artist =
    video.ownerText?.runs?.map((r) => r.text).join('') ||
    video.longBylineText?.runs?.map((r) => r.text).join('') ||
    '';
  const durationText = video.lengthText?.simpleText || '';
  const thumbnails = video.thumbnail?.thumbnails || [];
  const thumbnail = thumbnails[thumbnails.length - 1]?.url || null;
  const videoUrl = `https://www.youtube.com/watch?v=${video.videoId}`;

  const track = {
    title,
    artist,
    durationMs: parseDurationTextToMs(durationText),
    spotifyUrl: null,
    audioSourceUrl: videoUrl,
    thumbnail,
    searchQuery: title,
    source: 'youtube',
  };

  return {
    kind: 'track',
    title: track.title,
    url: videoUrl,
    thumbnail,
    tracks: [track],
  };
}

export async function resolveQueryOrUrl(input, { maxTracks = 50 } = {}) {
  const trimmed = input.trim();
  const isUrl = isHttpUrl(trimmed);

  // Fast path 1: Link video YouTube tunggal (hindari 2x spawn yt-dlp!)
  if (isUrl && isSingleYouTubeVideoUrl(trimmed)) {
    try {
      const fast = await fastResolveYouTubeVideo(trimmed);
      if (fast) return fast;
    } catch {
      // Fallback ke yt-dlp di bawah
    }
  }

  // Fast path 2: Pencarian judul lagu langsung (hindari 2x spawn yt-dlp!)
  if (!isUrl) {
    try {
      const fast = await fastSearchYouTube(trimmed);
      if (fast) return fast;
    } catch {
      // Fallback ke yt-dlp di bawah
    }
  }

  const target = isUrl ? trimmed : `ytsearch1:${trimmed}`;
  const data = await runYtDlpJson([
    ...getBaseYtDlpArgs(),
    '--dump-single-json',
    '--flat-playlist',
    '--skip-download',
    target,
  ]);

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

export async function deletePreloadedFile(track) {
  const filePath = track?.preloadedFile;
  if (!filePath) return;
  track.preloadedFile = null;
  try {
    await unlink(filePath);
  } catch {
    // Ignore if already removed
  }
}

function readProbeHeader(sourceStream, minBytes = 4096) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanupListeners = () => {
      sourceStream.off('data', onData);
      sourceStream.off('end', onEnd);
      sourceStream.off('error', onError);
    };

    const finish = (ended) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (!ended) sourceStream.pause();
      const header = Buffer.concat(chunks);
      if (header.length === 0) {
        reject(new Error('Stream audio kosong.'));
        return;
      }
      resolvePromise({ header, ended });
    };

    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= minBytes) {
        finish(false);
      }
    };

    const onEnd = () => finish(true);
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    };

    sourceStream.on('data', onData);
    sourceStream.once('end', onEnd);
    sourceStream.once('error', onError);
  });
}

async function probeOrTranscode(sourceStream, onBaseCleanup) {
  const { header, ended } = await readProbeHeader(sourceStream);

  // Deteksi tipe container pada buffer salinan agar sourceStream tidak rusak
  let detectedType = StreamType.Arbitrary;
  try {
    const probeResult = await demuxProbe(Readable.from([header], { objectMode: false }));
    detectedType = probeResult.type;
  } catch {
    detectedType = StreamType.Arbitrary;
  }

  // Susun ulang stream bersih: header dulu baru lanjutkan sourceStream
  const passthrough = new PassThrough();
  sourceStream.on('error', (err) => passthrough.destroy(err));
  passthrough.write(header);
  if (ended) {
    passthrough.end();
  } else {
    sourceStream.pipe(passthrough);
    sourceStream.resume();
  }

  // Jika sudah WebM Opus atau Ogg Opus, putar langsung tanpa FFmpeg (nol beban CPU & nol delay!)
  if (detectedType === StreamType.WebmOpus || detectedType === StreamType.OggOpus) {
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        sourceStream.unpipe(passthrough);
      } catch {
        // Ignore
      }
      try {
        passthrough.destroy();
      } catch {
        // Ignore
      }
      onBaseCleanup();
    };

    passthrough.on('close', cleanup);
    return {
      stream: passthrough,
      inputType: detectedType,
      cleanup,
    };
  }

  // Fallback untuk format non-Opus (mis. M4A/MP3): transcode dengan FFmpeg low-latency
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-probesize',
      '32768',
      '-analyzeduration',
      '0',
      '-fflags',
      'nobuffer',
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

  let ffmpegStderr = '';
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      sourceStream.unpipe(passthrough);
    } catch {
      // Ignore
    }
    try {
      passthrough.unpipe(ffmpeg.stdin);
    } catch {
      // Ignore
    }
    try {
      ffmpeg.stdin.end();
    } catch {
      // Ignore
    }
    try {
      passthrough.destroy();
    } catch {
      // Ignore
    }
    safeKill(ffmpeg);
    onBaseCleanup();
  };

  ffmpeg.stderr.on('data', (chunk) => {
    ffmpegStderr += chunk.toString('utf8');
  });

  passthrough.on('error', () => {});
  ffmpeg.stdin.on('error', () => {});
  passthrough.pipe(ffmpeg.stdin);

  ffmpeg.on('error', (err) => {
    ffmpeg.stdout.destroy(new Error(`Gagal menjalankan FFmpeg: ${err.message}`));
    cleanup();
  });

  ffmpeg.on('close', (code) => {
    if (!cleaned && code !== 0 && code !== null && ffmpegStderr.trim()) {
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

async function spawnYtDlpStream(target, { useRemoteEjs = false, fastClient = true } = {}) {
  const ytdlp = spawn(
    getYtDlpPath(),
    [
      ...getBaseYtDlpArgs({ useRemoteEjs, fastClient }),
      '-f',
      AUDIO_FORMAT,
      '--no-playlist',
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

  let ytdlpStderr = '';
  let stopped = false;

  ytdlp.stderr.on('data', (chunk) => {
    ytdlpStderr += chunk.toString('utf8');
  });

  const killYtDlp = () => {
    if (stopped) return;
    stopped = true;
    safeKill(ytdlp);
  };

  const exitErrorPromise = new Promise((_, reject) => {
    ytdlp.on('error', (err) => {
      reject(new Error(`Gagal menjalankan yt-dlp: ${err.message}`));
    });
    ytdlp.on('close', (code) => {
      if (!stopped && code !== 0 && code !== null) {
        reject(new Error(ytdlpStderr.trim() || `yt-dlp keluar dengan kode ${code}`));
      }
    });
  });

  // Hindari unhandled rejection jika probe berhasil lebih dulu
  exitErrorPromise.catch(() => {});

  try {
    const result = await Promise.race([
      probeOrTranscode(ytdlp.stdout, killYtDlp),
      exitErrorPromise,
    ]);

    // Jika yt-dlp gagal di tengah stream, teruskan error ke output stream
    ytdlp.on('close', (code) => {
      if (!stopped && code !== 0 && code !== null) {
        const detail = ytdlpStderr.trim() || `yt-dlp exit code ${code}`;
        result.stream.destroy(new Error(`Gagal mengambil audio: ${detail}`));
        result.cleanup();
      }
    });

    return result;
  } catch (err) {
    killYtDlp();
    const detail = ytdlpStderr.trim() || err.message;
    throw new Error(`Gagal mengambil audio: ${detail}`);
  }
}

export async function createAudioStream(track, { keepPreloadedFile = false } = {}) {
  // Jalur super cepat: jika lagu sudah di-preload ke file sementara, langsung putar (< 0.1 detik!)
  if (track.preloadedFile && existsSync(track.preloadedFile)) {
    const filePath = track.preloadedFile;
    const fileStream = createReadStream(filePath);
    let cleaned = false;
    const onBaseCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        fileStream.destroy();
      } catch {
        // Ignore
      }
      if (!keepPreloadedFile) {
        deletePreloadedFile(track).catch(() => {});
      }
    };

    try {
      return await probeOrTranscode(fileStream, onBaseCleanup);
    } catch {
      onBaseCleanup();
      // Jika file preload rusak, lanjut fallback ke yt-dlp live
    }
  }

  const target = track.audioSourceUrl || `ytsearch1:${track.searchQuery}`;
  const tStart = Date.now();

  try {
    const res = await spawnYtDlpStream(target, { useRemoteEjs: false, fastClient: true });
    console.log(
      `[Timing] Audio live (mode cepat): ${Date.now() - tStart}ms | type=${res.inputType}`
    );
    return res;
  } catch (err) {
    console.warn(
      `[yt-dlp] Mode cepat gagal dalam ${Date.now() - tStart}ms (${err.message.slice(0, 120)}), fallback ke default...`
    );
    // Fallback ke client default (termasuk tv_samsung) + remote EJS jika mode cepat gagal
    const needsRemoteEjs =
      process.env.YTDLP_REMOTE_EJS !== '1' &&
      /403|forbidden|ejs|challenge|signature/i.test(err.message);
    const res = await spawnYtDlpStream(target, {
      useRemoteEjs: needsRemoteEjs,
      fastClient: false,
    });
    console.log(
      `[Timing] Audio live (fallback): ${Date.now() - tStart}ms | type=${res.inputType}`
    );
    return res;
  }
}

export function preloadTrack(track) {
  if (!track || track.preloadedFile) {
    return { promise: Promise.resolve(false), cancel: () => {} };
  }

  const target = track.audioSourceUrl || `ytsearch1:${track.searchQuery}`;
  const tmpFile = join(tmpdir(), `dc-bot-${randomBytes(6).toString('hex')}.audio`);

  let proc = null;
  let cancelled = false;

  const runDownload = ({ useRemoteEjs = false, fastClient = true } = {}) =>
    new Promise((resolvePromise, reject) => {
      if (cancelled) {
        resolvePromise(false);
        return;
      }

      proc = spawn(
        getYtDlpPath(),
        [
          ...getBaseYtDlpArgs({ useRemoteEjs, fastClient }),
          '-f',
          AUDIO_FORMAT,
          '--no-playlist',
          '--quiet',
          '--no-progress',
          '-o',
          tmpFile,
          target,
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        }
      );

      let stderr = '';
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (cancelled) {
          unlink(tmpFile).catch(() => {});
          resolvePromise(false);
          return;
        }
        if (code === 0 && existsSync(tmpFile)) {
          track.preloadedFile = tmpFile;
          resolvePromise(true);
        } else {
          unlink(tmpFile).catch(() => {});
          reject(new Error(stderr.trim() || `preload exit ${code}`));
        }
      });
    });

  const promise = runDownload({ useRemoteEjs: false, fastClient: true }).catch((err) => {
    if (cancelled) return false;
    const needsRemoteEjs =
      process.env.YTDLP_REMOTE_EJS !== '1' &&
      /403|forbidden|ejs|challenge|signature/i.test(err.message);
    return runDownload({ useRemoteEjs: needsRemoteEjs, fastClient: false }).catch(() => false);
  });

  const cancel = () => {
    cancelled = true;
    safeKill(proc);
    unlink(tmpFile).catch(() => {});
  };

  return { promise, cancel };
}
