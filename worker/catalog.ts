import { cleanText, normalize, type Track } from '../src/types';

const item = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const list = (value: unknown) => Array.isArray(value) ? value.map(item) : [];
const str = (value: unknown) => cleanText(typeof value === 'string' || typeof value === 'number' ? String(value) : '');
const artists = (value: unknown) => list(value).map(row => str(row.name)).filter(Boolean).join(' / ');

export function qqId(link: unknown) {
  if (typeof link !== 'string') return null;
  try {
    const url = new URL(link.trim());
    if (url.origin !== 'https://y.qq.com' || url.username || url.password) return null;
    return url.pathname.match(/^\/n\/ryqq(?:_v2)?\/playlist\/(\d{1,20})\/?$/)?.[1] ?? null;
  } catch { return null; }
}

export function parseQQ(raw: string) {
  const response = item(JSON.parse(raw.trim().replace(/^jsonCallback\(([\s\S]*)\);?$/, '$1')));
  const playlist = list(response.cdlist)[0];
  if (response.code !== 0 || !playlist || !Array.isArray(playlist.songlist)) return null;
  const tracks: Track[] = list(playlist.songlist).flatMap(row => {
    const id = str(row.songmid);
    const title = str(row.songname);
    return id && title ? [{ id, title, artist: artists(row.singer), album: str(row.albumname), source: 'qq' }] : [];
  });
  return { title: str(playlist.dissname) || 'QQ 音乐歌单', tracks };
}

export async function qqPlaylist(id: string) {
  const url = new URL('https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg');
  url.search = new URLSearchParams({ type: '1', json: '1', utf8: '1', disstid: id, format: 'json', g_tk: '5381' }).toString();
  try {
    const response = await fetch(url, { headers: { referer: 'https://y.qq.com/', 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(7000) });
    return response.ok ? parseQQ(await response.text()) : null;
  } catch { return null; }
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 歌词查询（在线）：网易官方歌词接口按编号查，酷我移动端接口按编号查；都用搜索得到的编号。 */
export async function externalLyrics(title: string, artist: string): Promise<{ lyrics: string | null; source: string } | null> {
  const results = await search((title + ' ' + artist).trim()).catch(() => [] as Track[]);
  const hit = matchSearch({ id: '', title, artist, source: 'file' }, results);
  if (!hit) return null;
  if (hit.source === 'netease') {
    try {
      const response = await fetch('https://music.163.com/api/song/lyric?id=' + encodeURIComponent(hit.id) + '&lv=1&kv=1&tv=-1', { headers: { referer: 'https://music.163.com/', 'user-agent': BROWSER_UA }, signal: AbortSignal.timeout(6000) });
      const payload = item(await response.json());
      const lyric = str(item(payload.lrc).lyric);
      if (lyric) return { lyrics: lyric, source: '网易歌词' };
    } catch { /* fallthrough */ }
  }
  if (hit.source === 'kuwo') {
    try {
      const response = await fetch('https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=' + encodeURIComponent(hit.id), { headers: { referer: 'https://m.kuwo.cn/', 'user-agent': BROWSER_UA }, signal: AbortSignal.timeout(6000) });
      const payload = item(await response.json());
      const rows = list(item(payload.data).lrclist);
      const lyric = rows.map(row => {
        const time = Number(row.time);
        const line = str(row.lineLyric);
        return line && Number.isFinite(time) ? '[' + fmtTime(time) + ']' + line : '';
      }).filter(Boolean).join('\n');
      if (lyric) return { lyrics: lyric, source: '酷我歌词' };
    } catch { /* fallthrough */ }
  }
  return null;
}

function fmtTime(seconds: number) {
  const min = Math.floor(seconds / 60);
  const sec = (seconds - min * 60).toFixed(2).padStart(5, '0');
  return String(min).padStart(2, '0') + ':' + sec;
}

/**
 * 酷我 r.s 返回单引号/无引号键、\xNN 转义的非标准 JSON（实测 2026-12），
 * JSON.parse 会失败，这里用一个小状态机宽容解析。
 */
export function parseKuwo(text: string): unknown {
  const decode = (value: string) => value
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  let i = 0;
  function skip() { while (i < text.length && /\s/.test(text[i])) i++; }
  function stringOf(quote: string) {
    i++; let out = '';
    while (i < text.length) {
      const c = text[i];
      if (c === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === 'x') { out += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16)); i += 4; continue; }
        out += next === 'n' ? '\n' : next;
        i += 2; continue;
      }
      if (c === quote) { i++; return decode(out); }
      out += c; i++;
    }
    return decode(out);
  }
  function value(): unknown {
    skip();
    const c = text[i];
    if (c === '{') return objectValue();
    if (c === '[') return arrayValue();
    if (c === "'" || c === '"') return stringOf(c);
    const start = i;
    while (i < text.length && !`'"{}[],:`.includes(text[i])) i++;
    const raw = text.slice(start, i).trim();
    if (raw === 'null') return null;
    if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
    return decode(raw);
  }
  function objectValue(): Record<string, unknown> {
    const obj: Record<string, unknown> = {}; i++;
    for (;;) {
      skip();
      if (text[i] === '}') { i++; return obj; }
      if (text[i] === ',') { i++; continue; }
      let key: string;
      if (text[i] === "'" || text[i] === '"') key = stringOf(text[i]);
      else { const start = i; while (i < text.length && text[i] !== ':' && text[i] !== ',') i++; key = text.slice(start, i).trim(); }
      skip();
      if (text[i] === ':') i++;
      obj[key] = value();
    }
  }
  function arrayValue(): unknown[] {
    const arr: unknown[] = []; i++;
    for (;;) {
      skip();
      if (text[i] === ']') { i++; return arr; }
      if (text[i] === ',') { i++; continue; }
      arr.push(value());
    }
  }
  return value();
}

const kuwoArtists = (row: Record<string, unknown>) => cleanText(String(row.ARTIST ?? '').replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/&\w+;/g, ' '));

export async function search(query: string, fetcher = fetch): Promise<Track[]> {
  const q = encodeURIComponent(query);
  const providers: { url: string; referer: string; parse: (payload: unknown) => Track[]; text?: boolean }[] = [
    { url: 'https://search.kuwo.cn/r.s?all=' + q + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=20&rformat=json&encoding=utf8&vipver=1', referer: 'https://www.kuwo.cn/', text: true, parse: payload => list(item(payload).abslist).flatMap(row => {
      const id = str(row.MUSICRID).replace(/^MUSIC_/, '');
      const title = str(row.SONGNAME);
      return id && title ? [{ id, title, artist: kuwoArtists(row), album: str(row.ALBUM), source: 'kuwo' }] : [];
    }) },
    { url: 'https://api.i-meto.com/meting/api?server=netease&type=search&id=' + q, referer: 'https://music.163.com/', parse: payload => list(payload).flatMap(row => {
      try {
        const id = new URL(str(row.url)).searchParams.get('id');
        return id && /^\d+$/.test(id) ? [{ id, title: str(row.title), artist: str(row.author), source: 'netease' }] : [];
      } catch { return []; }
    }) },
    { url: 'https://music.163.com/api/search/pc?s=' + q + '&limit=20&offset=0&type=1', referer: 'https://music.163.com/', parse: payload => list(item(item(payload).result).songs).map(row => ({ id: str(row.id), title: str(row.name), artist: artists(row.artists), album: str(item(row.album).name), source: 'netease' })) },
  ];
  let received = false;
  for (const provider of providers) {
    try {
      const response = await fetcher(provider.url, { headers: { referer: provider.referer, 'user-agent': BROWSER_UA }, signal: AbortSignal.timeout(3500) });
      if (!response.ok) continue;
      const payload: unknown = provider.text ? parseKuwo(await response.text()) : await response.json();
      if (item(payload).code === -462) continue;
      received = true;
      const unique = new Map(provider.parse(payload).filter(track => track.id && track.title).map(track => [track.id, track]));
      if (unique.size) return [...unique.values()];
    } catch { continue; }
  }
  if (!received) throw new Error('搜索服务暂时不可用，请稍后重试');
  return [];
}

/** 匹配用的歌名键：归一化并去掉全部空格，QQ/酷我标题的空格差异不影响匹配。 */
const matchTitle = (value: string) => normalize(value).replace(/\s+/g, '');

/** 先按来源+编号匹配，再按归一化歌名匹配，避免同名不同歌错配。 */
export function matchTrack<T extends Track>(track: Track, entries: T[]): T | undefined {
  const title = matchTitle(track.title);
  return entries.find(entry => entry.source === track.source && entry.id === track.id)
    ?? entries.find(entry => matchTitle(entry.title) === title);
}

/** 在搜索结果里找同一首歌：歌名完全一致，歌手也一致才算命中，避免同名错配。 */
export function matchSearch(track: Track, results: Track[]): Track | null {
  const title = matchTitle(track.title);
  const artist = track.artist ? normalize(track.artist).replace(/\s+/g, '') : '';
  const exact = results.find(row => matchTitle(row.title) === title
    && (!artist || artist.split(' / ').some(part => normalize(row.artist).replace(/\s+/g, '').split(' / ').includes(part))));
  return exact ?? null;
}
