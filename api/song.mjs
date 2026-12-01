import { readFileSync } from 'node:fs';

const API_ORIGIN = (process.env.VITE_API_URL || 'https://api.rawchunks.space').replace(/\/+$/, '');
const START_MARK = '<!--SONG_META_START-->';
const END_MARK = '<!--SONG_META_END-->';

let cachedHtml = null;

function readIndexHtml() {
  if (cachedHtml !== null) return cachedHtml;
  cachedHtml = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  return cachedHtml;
}

function injectHead(html, headTags) {
  const startIdx = html.indexOf(START_MARK);
  const endIdx = html.indexOf(END_MARK);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return `${html.slice(0, startIdx)}${headTags}${html.slice(endIdx + END_MARK.length)}`;
  }
  const closeHead = html.indexOf('</head>');
  if (closeHead !== -1) {
    return `${html.slice(0, closeHead)}\n${headTags}\n${html.slice(closeHead)}`;
  }
  return html;
}

export default async function songHandler(req, res) {
  const baseHtml = readIndexHtml();
  const url = new URL(req.url || '/', 'https://app.rawchunks.space');
  const creator = (url.searchParams.get('creator') || '').trim();
  const song = (url.searchParams.get('song') || '').trim();
  const ua = String(req.headers['user-agent'] || '');

  let html = baseHtml;
  if (creator && song) {
    try {
      const target = `${API_ORIGIN}/unfurl/${encodeURIComponent(creator)}/${encodeURIComponent(song)}?origin=app&mode=head`;
      const upstream = await fetch(target, {
        headers: {
          'user-agent': ua,
          'x-forwarded-host': 'app.rawchunks.space',
        },
        signal: AbortSignal.timeout(2500),
      });
      if (upstream.ok) {
        const headTags = await upstream.text();
        if (headTags.includes('og:title')) {
          html = injectHead(baseHtml, headTags);
        }
      }
    } catch {
      // Serve base SPA HTML if backend metadata times out
    }
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Vary', 'User-Agent');
  res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(html);
}
