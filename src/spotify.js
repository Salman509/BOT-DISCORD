const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SPOTIFY_URL_REGEX =
  /^https?:\/\/(?:open\.spotify\.com|play\.spotify\.com|spotify\.link|spoti\.fi)\//i;
const SPOTIFY_URI_REGEX = /^spotify:(track|album|playlist):([A-Za-z0-9]+)$/i;
const SPOTIFY_PATH_REGEX =
  /open\.spotify\.com\/(?:intl-[a-z]{2,5}\/)?(track|album|playlist)\/([A-Za-z0-9]+)/i;

let cachedApiToken = null;
let cachedApiTokenExpiresAt = 0;

export function isSpotifyUrl(input) {
  if (!input) return false;
  const trimmed = input.trim();
  return SPOTIFY_URL_REGEX.test(trimmed) || SPOTIFY_URI_REGEX.test(trimmed);
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/\u00a0/g, ' ')
    .trim();
}

function spotifyUriToUrl(uri) {
  const match = uri?.match(/^spotify:(track|album|playlist):([A-Za-z0-9]+)$/i);
  if (!match) return null;
  return `https://open.spotify.com/${match[1].toLowerCase()}/${match[2]}`;
}

async function parseSpotifyTarget(rawInput) {
  const trimmed = rawInput.trim();

  const uriMatch = trimmed.match(SPOTIFY_URI_REGEX);
  if (uriMatch) {
    return {
      type: uriMatch[1].toLowerCase(),
      id: uriMatch[2],
      canonicalUrl: `https://open.spotify.com/${uriMatch[1].toLowerCase()}/${uriMatch[2]}`,
    };
  }

  let urlToParse = trimmed;

  // Expand short links like https://spotify.link/... or https://spoti.fi/...
  if (/^https?:\/\/(?:spotify\.link|spoti\.fi)\//i.test(trimmed)) {
    const res = await fetch(trimmed, {
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT },
    });
    urlToParse = res.url || trimmed;
  }

  const pathMatch = urlToParse.match(SPOTIFY_PATH_REGEX);
  if (!pathMatch) {
    throw new Error(
      'Link Spotify tidak dikenali. Gunakan link track, album, atau playlist dari Spotify.'
    );
  }

  const type = pathMatch[1].toLowerCase();
  const id = pathMatch[2];
  return {
    type,
    id,
    canonicalUrl: `https://open.spotify.com/${type}/${id}`,
  };
}

function buildTrack({ title, artist, durationMs = 0, spotifyUrl, thumbnail = null }) {
  const cleanTitle = decodeHtmlEntities(title || 'Unknown Track');
  const cleanArtist = decodeHtmlEntities(artist || '');
  const searchQuery = cleanArtist ? `${cleanTitle} ${cleanArtist} audio` : `${cleanTitle} audio`;

  return {
    title: cleanTitle,
    artist: cleanArtist,
    durationMs: Number(durationMs) || 0,
    spotifyUrl,
    thumbnail,
    searchQuery,
    source: 'spotify',
  };
}

async function getSpotifyApiToken() {
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;

  if (cachedApiToken && Date.now() < cachedApiTokenExpiresAt - 30_000) {
    return cachedApiToken;
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (!res.ok) {
    throw new Error(`Spotify API auth failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  cachedApiToken = data.access_token;
  cachedApiTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedApiToken;
}

async function resolveViaSpotifyApi(type, id, canonicalUrl, maxTracks) {
  const token = await getSpotifyApiToken();
  if (!token) return null;

  const headers = { Authorization: `Bearer ${token}` };

  if (type === 'track') {
    const res = await fetch(`https://api.spotify.com/v1/tracks/${id}`, { headers });
    if (!res.ok) throw new Error(`Spotify API track error (HTTP ${res.status})`);
    const data = await res.json();
    const artist = (data.artists || []).map((a) => a.name).join(', ');
    const thumbnail = data.album?.images?.[0]?.url || null;
    const track = buildTrack({
      title: data.name,
      artist,
      durationMs: data.duration_ms,
      spotifyUrl: data.external_urls?.spotify || canonicalUrl,
      thumbnail,
    });
    return {
      kind: 'track',
      title: track.title,
      url: canonicalUrl,
      thumbnail,
      tracks: [track],
    };
  }

  if (type === 'album') {
    const res = await fetch(`https://api.spotify.com/v1/albums/${id}`, { headers });
    if (!res.ok) throw new Error(`Spotify API album error (HTTP ${res.status})`);
    const data = await res.json();
    const thumbnail = data.images?.[0]?.url || null;
    const items = (data.tracks?.items || []).slice(0, maxTracks);
    const tracks = items.map((item) =>
      buildTrack({
        title: item.name,
        artist: (item.artists || []).map((a) => a.name).join(', '),
        durationMs: item.duration_ms,
        spotifyUrl: item.external_urls?.spotify || canonicalUrl,
        thumbnail,
      })
    );
    return {
      kind: 'album',
      title: data.name || 'Spotify Album',
      url: canonicalUrl,
      thumbnail,
      tracks,
    };
  }

  if (type === 'playlist') {
    const res = await fetch(`https://api.spotify.com/v1/playlists/${id}`, { headers });
    if (!res.ok) throw new Error(`Spotify API playlist error (HTTP ${res.status})`);
    const data = await res.json();
    const thumbnail = data.images?.[0]?.url || null;
    const tracks = [];

    let items = data.tracks?.items || [];
    let nextUrl = data.tracks?.next || null;

    while (tracks.length < maxTracks) {
      for (const entry of items) {
        const item = entry?.track;
        if (!item || !item.name) continue;
        tracks.push(
          buildTrack({
            title: item.name,
            artist: (item.artists || []).map((a) => a.name).join(', '),
            durationMs: item.duration_ms,
            spotifyUrl: item.external_urls?.spotify || canonicalUrl,
            thumbnail: item.album?.images?.[0]?.url || thumbnail,
          })
        );
        if (tracks.length >= maxTracks) break;
      }

      if (!nextUrl || tracks.length >= maxTracks) break;
      const nextRes = await fetch(nextUrl, { headers });
      if (!nextRes.ok) break;
      const nextData = await nextRes.json();
      items = nextData.items || [];
      nextUrl = nextData.next || null;
    }

    return {
      kind: 'playlist',
      title: data.name || 'Spotify Playlist',
      url: canonicalUrl,
      thumbnail,
      tracks,
    };
  }

  return null;
}

function extractImageUrl(entity) {
  return (
    entity?.visualIdentity?.image?.[0]?.url ||
    entity?.coverArt?.sources?.[0]?.url ||
    entity?.images?.[0]?.url ||
    null
  );
}

async function resolveViaEmbedPage(type, id, canonicalUrl, maxTracks) {
  const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;
  const res = await fetch(embedUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (!res.ok) {
    throw new Error(`Spotify embed request failed (HTTP ${res.status})`);
  }

  const html = await res.text();
  const nextDataMatch = html.match(
    /<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/i
  );
  if (!nextDataMatch) {
    throw new Error('Metadata __NEXT_DATA__ tidak ditemukan di halaman embed Spotify.');
  }

  const parsed = JSON.parse(nextDataMatch[1]);
  const entity = parsed?.props?.pageProps?.state?.data?.entity;
  if (!entity) {
    throw new Error('Data lagu Spotify tidak ditemukan (mungkin playlist privat atau link tidak valid).');
  }

  const thumbnail = extractImageUrl(entity);

  if (type === 'track') {
    const artist = Array.isArray(entity.artists)
      ? entity.artists.map((a) => a.name).filter(Boolean).join(', ')
      : entity.subtitle || '';

    const track = buildTrack({
      title: entity.name || entity.title,
      artist,
      durationMs: entity.duration || 0,
      spotifyUrl: canonicalUrl,
      thumbnail,
    });

    return {
      kind: 'track',
      title: track.title,
      url: canonicalUrl,
      thumbnail,
      tracks: [track],
    };
  }

  const rawList = Array.isArray(entity.trackList) ? entity.trackList : [];
  if (rawList.length === 0) {
    throw new Error('Daftar lagu pada album/playlist Spotify kosong atau bersifat privat.');
  }

  const tracks = rawList.slice(0, maxTracks).map((item) =>
    buildTrack({
      title: item.title || item.name,
      artist: item.subtitle || '',
      durationMs: item.duration || 0,
      spotifyUrl: spotifyUriToUrl(item.uri) || canonicalUrl,
      thumbnail,
    })
  );

  return {
    kind: type,
    title: decodeHtmlEntities(entity.name || entity.title || `Spotify ${type}`),
    url: canonicalUrl,
    thumbnail,
    tracks,
  };
}

function getMetaTag(html, property) {
  const regex = new RegExp(
    `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const reverseRegex = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${property}["']`,
    'i'
  );
  return decodeHtmlEntities(html.match(regex)?.[1] || html.match(reverseRegex)?.[1] || '');
}

async function resolveTrackViaFallback(canonicalUrl) {
  const res = await fetch(canonicalUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (!res.ok) {
    throw new Error(`Gagal membuka halaman Spotify (HTTP ${res.status})`);
  }

  const html = await res.text();
  const ogTitle = getMetaTag(html, 'og:title');
  const ogDescription = getMetaTag(html, 'og:description');
  const ogImage = getMetaTag(html, 'og:image') || null;
  const pageTitle = decodeHtmlEntities(html.match(/<title>([^<]+)<\/title>/i)?.[1] || '');

  let title = ogTitle;
  let artist = '';

  // Typical <title>: "Song Name - song and lyrics by Artist | Spotify"
  const titleMatch = pageTitle.match(/^(.+?)\s*-\s*song(?:\s+and\s+lyrics)?\s+by\s+(.+?)\s*\|\s*Spotify$/i);
  if (titleMatch) {
    title = title || titleMatch[1].trim();
    artist = titleMatch[2].trim();
  } else if (ogDescription) {
    // Typical og:description: "Artist · Song · 2023" or "Listen to X on Spotify. Artist · Song · 2023."
    const cleanedDesc = ogDescription.replace(/^Listen to .+? on Spotify\.\s*/i, '');
    const firstPart = cleanedDesc.split('·')[0]?.trim();
    if (firstPart) artist = firstPart;
  }

  if (!title) {
    throw new Error('Tidak dapat membaca judul lagu dari link Spotify ini.');
  }

  const track = buildTrack({
    title,
    artist,
    durationMs: 0,
    spotifyUrl: canonicalUrl,
    thumbnail: ogImage,
  });

  return {
    kind: 'track',
    title: track.title,
    url: canonicalUrl,
    thumbnail: ogImage,
    tracks: [track],
  };
}

export async function resolveSpotify(rawInput, { maxTracks = 50 } = {}) {
  const { type, id, canonicalUrl } = await parseSpotifyTarget(rawInput);

  // 1. Optional Spotify API (if SPOTIFY_CLIENT_ID & SPOTIFY_CLIENT_SECRET are configured)
  if (process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET) {
    try {
      const apiResult = await resolveViaSpotifyApi(type, id, canonicalUrl, maxTracks);
      if (apiResult && apiResult.tracks.length > 0) {
        return apiResult;
      }
    } catch (err) {
      console.warn('[Spotify API fallback]', err.message);
    }
  }

  // 2. Primary keyless method: Spotify embed __NEXT_DATA__ (supports track, album, playlist!)
  try {
    return await resolveViaEmbedPage(type, id, canonicalUrl, maxTracks);
  } catch (embedError) {
    if (type === 'track') {
      return await resolveTrackViaFallback(canonicalUrl);
    }
    throw embedError;
  }
}
