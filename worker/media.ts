import { externalLyrics, matchSearch, matchTrack } from './catalog';
import { sourceLabel, type LyricsResult, type PlaybackResult, type Track } from '../src/types';

export type LibraryTrack = Track & { key: string; lyrics?: string };
export type MediaEnv = { MUSIC?: R2Bucket; ALLOW_EXTERNAL_AUDIO?: string };

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PROBE_BYTES = 12;

export const externalEnabled = (env: MediaEnv) => env.ALLOW_EXTERNAL_AUDIO !== 'false';

export async function library(env: MediaEnv): Promise<LibraryTrack[]> {
  const object = await env.MUSIC?.get('catalog.json');
  if (!object) return [];
  const entries: unknown = await object.json();
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry): entry is LibraryTrack => Boolean(entry) && typeof entry.id === 'string' && typeof entry.title === 'string' && typeof entry.artist === 'string' && typeof entry.key === 'string' && entry.key.startsWith('audio/'));
}

export function isAudio(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  return /^(ID3|fLaC|OggS)/.test(text) || (text.startsWith('RIFF') && text.slice(8, 12) === 'WAVE')
    || new TextDecoder().decode(bytes.slice(4, 8)) === 'ftyp' || (bytes[0] === 255 && (bytes[1] & 224) === 224);
}

/** 在线播放来源：酷我官方 anti.s 直链、网易 outer 分享链。QQ 编号需登录态才能解析，未配置时只能靠歌名匹配。 */
export const upstreamUrl = (kind: 'kuwo' | 'netease', id: string) => kind === 'kuwo'
  ? 'https://antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_' + encodeURIComponent(id) + '&response=res&format=mp3&br=128kmp3'
  : 'https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(id);

const upstreamReferer = (kind: 'kuwo' | 'netease') => kind === 'kuwo' ? 'https://www.kuwo.cn/' : 'https://music.163.com/';

/**
 * 拉取在线音频：透传 Range，校验开头音频魔数（只看状态码会放行网易 VIP 歌曲返回的 404 页面）。
 * 返回流、状态与头信息，由 proxyAudio 组装 Response。
 */
export async function fetchUpstream(kind: 'kuwo' | 'netease', id: string, range: string | null, fetcher = fetch) {
  const response = await fetcher(upstreamUrl(kind, id), {
    headers: { 'user-agent': BROWSER_UA, referer: upstreamReferer(kind), ...(range ? { range } : {}) },
    redirect: 'follow',
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const first = new Uint8Array((await reader.read()).value ?? []);
  if (!first.length || !isAudio(first.subarray(0, PROBE_BYTES))) { void reader.cancel(); return null; }
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(first); },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel() { void reader.cancel(); },
  });
  return {
    body,
    status: response.status,
    contentType: response.headers.get('content-type') ?? 'audio/mpeg',
    contentRange: response.headers.get('content-range'),
    contentLength: response.headers.get('content-length'),
  };
}

/** 播放解析：先本地曲库（编号或歌名匹配），失败后按歌名+歌手在在线来源里精确匹配。 */
export async function resolvePlayback(env: MediaEnv, track: Track, onlineResults?: Track[]): Promise<PlaybackResult | null> {
  const catalog = await library(env);
  const match = matchTrack(track, catalog);
  if (match && env.MUSIC) {
    const sample = await env.MUSIC.get(match.key, { range: { offset: 0, length: PROBE_BYTES } });
    if (sample && isAudio(new Uint8Array(await sample.arrayBuffer()))) {
      return { url: '/api/audio?kind=library&key=' + encodeURIComponent(match.key), kind: 'library', matchType: match.source === track.source && match.id === track.id ? '编号匹配' : '歌名匹配' };
    }
  }
  if (externalEnabled(env) && onlineResults) {
    const online = matchSearch(track, onlineResults);
    if (online && (online.source === 'kuwo' || online.source === 'netease')) {
      const probe = await fetchUpstream(online.source, online.id, 'bytes=0-' + (PROBE_BYTES - 1));
      if (probe) {
        void probe.body.cancel();
        return { url: '/api/audio?kind=' + online.source + '&id=' + encodeURIComponent(online.id), kind: online.source, matchType: '歌名匹配' };
      }
    }
  }
  return null;
}

/** 在线音频代理：Range 透传、魔数校验，X-Tingyu-Upstream 报告实际来源（ASCII 值，供程序读取）。 */
export async function proxyAudio(kind: 'kuwo' | 'netease', id: string, range: string | null) {
  const upstream = await fetchUpstream(kind, id, range);
  if (!upstream) return null;
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Tingyu-Upstream': kind });
  headers.set('Content-Type', upstream.contentType.startsWith('audio/') ? upstream.contentType : 'audio/mpeg');
  if (upstream.status === 206) {
    if (upstream.contentRange) headers.set('Content-Range', upstream.contentRange);
    if (upstream.contentLength) headers.set('Content-Length', upstream.contentLength);
    return new Response(upstream.body, { status: 206, headers });
  }
  if (upstream.contentLength) headers.set('Content-Length', upstream.contentLength);
  return new Response(upstream.body, { status: 200, headers });
}

export async function streamAudio(env: MediaEnv, key: string, range: string | null) {
  if (!key.startsWith('audio/') || key.includes('..')) return new Response(null, { status: 404 });
  const entry = (await library(env)).find(track => track.key === key);
  const object = entry && await env.MUSIC?.head(entry.key);
  if (!entry || !object || !env.MUSIC) return new Response(null, { status: 404 });
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Tingyu-Upstream': 'library' });
  object.writeHttpMetadata(headers);
  headers.set('Content-Type', headers.get('Content-Type')?.startsWith('audio/') ? headers.get('Content-Type')! : 'audio/mpeg');
  let offset = 0;
  let end = object.size - 1;
  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (match?.[1]) {
      offset = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) offset = Math.max(0, object.size - Number(match[2]));
    if (!match || (!match[1] && !match[2]) || offset > end || !Number.isSafeInteger(offset)) {
      headers.set('Content-Range', 'bytes */' + object.size);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', 'bytes ' + offset + '-' + end + '/' + object.size);
  }
  const length = Math.max(0, end - offset + 1);
  const body = await env.MUSIC.get(entry.key, range ? { range: { offset, length } } : undefined);
  if (!body) return new Response(null, { status: 404 });
  headers.set('Content-Length', String(length));
  return new Response(body.body, { status: range ? 206 : 200, headers });
}

/** 歌词查询：本地曲库优先，其次在线来源按歌名+歌手匹配。 */
export async function resolveLyrics(env: MediaEnv, title: string, artist: string): Promise<LyricsResult | null> {
  const probe: Track = { id: '', title, artist, source: 'file' };
  const catalog = await library(env);
  const libraryMatch = matchTrack(probe, catalog);
  if (libraryMatch?.lyrics?.trim()) return { lyrics: libraryMatch.lyrics, source: '本地曲库' };
  if (!externalEnabled(env)) return null;
  return externalLyrics(title, artist);
}
