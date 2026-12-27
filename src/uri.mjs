// Local-file references as text, in both forms Spotify uses.

// %20 for spaces and %2B for plus decode the same way whether or not the
// reader treats "+" as a space, so what we send is unambiguous.
const enc = encodeURIComponent;
const dec = (s) => decodeURIComponent(s.replace(/\+/g, ' '));

export function toUri({ artist, album, title, duration }) {
  return `spotify:local:${enc(artist)}:${enc(album)}:${enc(title)}:${duration}`;
}

export function toLink({ artist, album, title, duration }) {
  return `https://open.spotify.com/local/${enc(artist)}/${enc(album)}/${enc(title)}/${duration}`;
}

/** Parses either form. Returns null if the text is not a local-file reference. */
export function parseLocal(raw) {
  const text = raw.trim();
  let parts;
  if (text.startsWith('spotify:local:')) {
    parts = text.slice('spotify:local:'.length).split(':');
  } else {
    const m = text.match(/^https?:\/\/open\.spotify\.com\/local\/([^?#]*)/);
    if (!m) return null;
    parts = m[1].split('/');
  }
  if (parts.length !== 4) return { raw: text, malformed: `expected 4 fields, got ${parts.length}` };
  try {
    const [artist, album, title] = parts.slice(0, 3).map(dec);
    return { raw: text, artist, album, title, duration: Number(parts[3]) };
  } catch {
    return { raw: text, malformed: 'bad percent-encoding' };
  }
}

/**
 * One spelling per playlist item, since Spotify writes spaces as "+" and we
 * write "%20". Throws on anything that is not a playlist item URI.
 */
export function canonicalUri(uri) {
  if (/^spotify:(track|episode):[A-Za-z0-9]+$/.test(uri)) return uri;
  const row = uri.startsWith('spotify:local:') && parseLocal(uri);
  if (!row || row.malformed) throw new Error(`Not a playlist item: ${uri.slice(0, 80)}`);
  return toUri(row);
}

export const parseRows = (text) => text.split(/\r?\n/).map(parseLocal).filter(Boolean);
