// Arma la lista de videos y estrenos de RX Drops. Las claves salen del entorno (GitHub) o de
// claves.env; nunca van dentro de la app ni se imprimen.
//   node herramientas/drops.mjs [salida.json]
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, '..');
const file = join(root, 'claves.env');
const keys = { ...process.env };
if (existsSync(file)) {
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const [name, ...rest] = line.split('=');
    const value = rest.join('=').trim();
    if (value) keys[name.trim()] ??= value;
  }
}
const missing = ['YOUTUBE_API_KEY', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'].filter((n) => !keys[n]);
if (missing.length) throw new Error(`Faltan en claves.env: ${missing.join(', ')}`);

const CHANNELS = ['@PlayStation', '@Xbox', '@NintendoAmerica', '@IGN', '@gametrailers'];
const MOST = 24;
const AGENT = 'RXAtlas/1.0';

// Los errores dicen quién falló y por qué, sin direcciones ni claves.
async function ask(who, url, options) {
  const answer = await fetch(url, options);
  if (!answer.ok) {
    const body = await answer.json().catch(() => ({}));
    throw new Error(`${who}: ${answer.status} ${body.error?.message ?? body.message ?? ''}`);
  }
  return answer.json();
}

const youtube = (path) =>
  ask('YouTube', `https://www.googleapis.com/youtube/v3/${path}`, { headers: { 'X-goog-api-key': keys.YOUTUBE_API_KEY } });

// «PT1H2M3S» en segundos.
const seconds = (text) => {
  const [, h = 0, m = 0, s = 0] = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(text ?? '') ?? [];
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};

async function videos() {
  const all = [];
  for (const handle of CHANNELS) {
    const channel = (await youtube(`channels?part=contentDetails&forHandle=${encodeURIComponent(handle)}`)).items?.[0];
    if (!channel) continue;
    const list = channel.contentDetails.relatedPlaylists.uploads;
    const items = (await youtube(`playlistItems?part=snippet&maxResults=20&playlistId=${list}`)).items ?? [];
    // Los de minuto y medio o menos son verticales casi siempre: se ven mal en la tarjeta.
    const ids = items.map((i) => i.snippet.resourceId.videoId).join(',');
    const long = new Set(
      (await youtube(`videos?part=contentDetails&id=${ids}`)).items?.filter((v) => seconds(v.contentDetails.duration) > 90).map((v) => v.id),
    );
    for (const { snippet } of items) {
      if (!long.has(snippet.resourceId.videoId)) continue;
      const image = snippet.thumbnails.maxres ?? snippet.thumbnails.medium;
      if (!image) continue;
      all.push({
        title: snippet.title,
        note: snippet.channelTitle,
        date: snippet.publishedAt,
        link: `https://www.youtube.com/watch?v=${snippet.resourceId.videoId}`,
        image: image.url,
      });
    }
  }
  return all.sort((a, b) => b.date.localeCompare(a.date)).slice(0, MOST);
}

let token;
async function igdb(path, body) {
  if (!token) {
    const who = new URLSearchParams({ client_id: keys.TWITCH_CLIENT_ID, client_secret: keys.TWITCH_CLIENT_SECRET, grant_type: 'client_credentials' });
    token = (await ask('Twitch', 'https://id.twitch.tv/oauth2/token', { method: 'POST', body: who })).access_token;
  }
  return ask('IGDB', `https://api.igdb.com/v4/${path}`, {
    method: 'POST',
    headers: { 'Client-ID': keys.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` },
    body,
  });
}

const GAME = 'fields name,url,first_release_date,total_rating,genres.name,platforms.abbreviation,cover.image_id;';
const art = (size, id) => `https://images.igdb.com/igdb/image/upload/t_${size}/${id}.jpg`;
const game = (g) => ({
  title: g.name,
  note: (g.platforms ?? []).map((p) => p.abbreviation).filter(Boolean).slice(0, 4).join(', '),
  date: g.first_release_date ? new Date(g.first_release_date * 1000).toISOString() : null,
  tags: (g.genres ?? []).slice(0, 2).map((x) => x.name),
  link: g.url,
  image: art('cover_big', g.cover.image_id),
});

// Los diez que más gente quiere jugar ahora mismo, según IGDB: salen los que todos conocen.
async function top() {
  const ranked = await igdb('popularity_primitives', 'fields game_id; where popularity_type = 2; sort value desc; limit 30;');
  const ids = ranked.map((r) => r.game_id);
  const games = await igdb('games', `${GAME} where id = (${ids}) & cover != null & (themes = null | themes != (42)); limit 30;`);
  const byId = new Map(games.map((g) => [g.id, g]));
  return ids.map((id) => byId.get(id)).filter(Boolean).slice(0, 10).map(game);
}

// Los más esperados de los próximos cuatro meses (en lo que se juega hoy), en orden de salida.
// El tema 42 es el erótico: fuera.
async function releases() {
  const now = Math.floor(Date.now() / 1000);
  const games = await igdb('games', `${GAME} where first_release_date > ${now} & first_release_date < ${now + 120 * 86400}
    & cover != null & hypes > 4 & platforms = (6,48,167,169,130,508) & (themes = null | themes != (42));
    sort hypes desc; limit 40;`);
  return games.sort((a, b) => a.first_release_date - b.first_release_date).map(game);
}

// Medios cuya licencia (CC BY-NC) deja citarlos mientras la app no gane dinero.
const NEWS = [['3DJuegos', 'https://www.3djuegos.com/feedburner.xml'], ['VidaExtra', 'https://www.vidaextra.com/feedburner.xml']];

export function feed(xml, outlet) {
  const field = (item, name) =>
    new RegExp(`<${name}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${name}>`).exec(item)?.[1].trim();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => ({
    title: field(item, 'title'),
    note: outlet,
    date: new Date(field(item, 'pubDate')).toISOString(),
    link: field(item, 'link'),
    image: /<img[^>]+src="(https:[^"]+)"/.exec(item)?.[1],
  })).filter((n) => n.title && n.link && n.image);
}

async function news() {
  const all = [];
  for (const [outlet, url] of NEWS) {
    const answer = await fetch(url, { headers: { 'User-Agent': AGENT } });
    if (answer.ok) all.push(...feed(await answer.text(), outlet));
  }
  return all.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 32);
}

// Ofertas de Steam con buena nota, por el enlace de CheapShark.
async function deals() {
  const list = await ask('CheapShark', 'https://www.cheapshark.com/api/1.0/deals?storeID=1&onSale=1&sortBy=Reviews&metacritic=75&pageSize=40', {
    headers: { 'User-Agent': AGENT },
  });
  return list.map((d) => ({
    title: d.title,
    note: 'Steam',
    price: d.salePrice,
    off: Math.round(Number(d.savings)),
    link: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
    image: d.steamAppID ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${d.steamAppID}/header.jpg` : d.thumb,
    spare: d.thumb,
  }));
}

const out = process.argv[2] ?? join(process.env.LOCALAPPDATA ?? root, 'RX Atlas', 'drops', 'extra.json');
// Si una fuente falla, las demás salen igual y esa conserva lo último que dio.
const before = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {};
const data = {};
for (const [name, get] of Object.entries({ videos, releases, top, news, deals })) {
  data[name] = await get().catch((e) => (console.error(e.message), []));
  if (!data[name].length) data[name] = before[name] ?? [];
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(data));
console.log(Object.entries(data).map(([k, v]) => `${k}: ${v.length}`).join(', '));
