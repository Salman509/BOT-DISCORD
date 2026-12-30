import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === 'win32';
const binaryName = isWindows ? 'yt-dlp.exe' : 'yt-dlp';
const downloadUrl = isWindows
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

const targetPath = resolve(__dirname, '..', 'bin', binaryName);

async function downloadYtDlp() {
  await mkdir(dirname(targetPath), { recursive: true });
  console.log(`Mengunduh ${binaryName} terbaru dari GitHub...`);

  const response = await fetch(downloadUrl, {
    redirect: 'follow',
    headers: { 'User-Agent': 'discord-spotify-music-bot' },
  });

  if (!response.ok || !response.body) {
    throw new Error(`Gagal mengunduh yt-dlp (HTTP ${response.status})`);
  }

  await pipeline(Readable.fromWeb(response.body), createWriteStream(targetPath));

  if (!isWindows) {
    const { chmod } = await import('node:fs/promises');
    await chmod(targetPath, 0o755);
  }

  console.log(`Berhasil disimpan ke: ${targetPath}`);
}

downloadYtDlp().catch((error) => {
  console.error('Gagal mengunduh yt-dlp:', error.message);
  process.exit(1);
});
