// A playlist can hold one picture instead of a website, under the key "site:/image.<type>".

export const PICTURE = /^\/image\.(webp|jpg|png|gif)$/;

/** What kind of picture the bytes are, whatever their name says. */
export function pictureType(bytes) {
  const start = String.fromCharCode(...bytes.subarray(0, 12));
  if (/^RIFF[^]{4}WEBP/.test(start)) return 'webp';
  if (start.startsWith('\xff\xd8\xff')) return 'jpg';
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  return /^GIF8[79]a/.test(start) ? 'gif' : null;
}

/** A page with nothing but the picture, no bigger than it is. */
export const picturePage = (type, base64) => `<!DOCTYPE html><meta charset="utf-8"><style>body{margin:0;background:#15173d}img{display:block;width:100vw;height:100vh;object-fit:scale-down}</style><img alt="The picture in this playlist" src="data:${type};base64,${base64}">`;
