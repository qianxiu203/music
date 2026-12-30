import { externalLyrics, matchSearch, matchTrack } from './catalog';
import { getOnlineChainOutcome, invalidateOnlineChain, type OnlineChainOptions, type UpstreamKind } from './chain';
import type { LyricsResult, PlaybackResult, Track } from '../src/types';
import { boundFetch, detectAudioKind, isAudio, openUpstream, PROBE_BYTES, refererFor, type UpstreamStream } from './upstream';

export { isAudio, detectAudioKind };

export type LibraryTrack = Track & { key: string; lyrics?: string };
export type MediaEnv = { MUSIC?: R2Bucket; ALLOW_EXTERNAL_AUDIO?: string; LX_SOURCE?: string; INJAHOW_SOURCE?: string };

export const externalEnabled = (env: MediaEnv) => env.ALLOW_EXTERNAL_AUDIO !== 'false';

/** 落雪音源开关：默认开启（外部音频允许时），LX_SOURCE=disabled 可整体关掉 */
export const lxEnabled = (env: MediaEnv) => externalEnabled(env) && String(env.LX_SOURCE ?? 'pdone_allinone') !== 'disabled';

/** injahow 音源开关：默认开启（外部音频允许时），INJAHOW_SOURCE=disabled 可整体关掉 */
export const injahowEnabled = (env: MediaEnv) => externalEnabled(env) && String(env.INJAHOW_SOURCE ?? 'injahow_meting') !== 'disabled';

export async function library(env: MediaEnv): Promise<LibraryTrack[]> {
  const object = await env.MUSIC?.get('catalog.json');
  if (!object) return [];
  const entries: unknown = await object.json();
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry): entry is LibraryTrack => Boolean(entry) && typeof entry.id === 'string' && typeof entry.title === 'string' && typeof entry.artist === 'string' && typeof entry.key === 'string' && entry.key.startsWith('audio/'));
}

export interface OnlineStreamOptions extends OnlineChainOptions {
  /** 浏览器传来的 Range */
  range: string | null;
}

/** 出流时的上游超时（覆盖到首字节） */
const STREAM_TIMEOUT_MS = 6000;

/**
 * 在线播放：取链（injahow 与落雪双源竞速，失败降级网易 outer）后按浏览器的 Range 出流。
 * 取链只在点播放时发生；直链在出流前再做一次字节验活，失效时重新取链。
 */
export async function streamOnlineAudio(options: OnlineStreamOptions): Promise<Response | null> {
  const fetcher = boundFetch(options.fetcher ?? fetch);
  // 取链与归因接口共用同一个 in-flight Promise：同一首歌同一时刻只取一次链
  const outcome = await getOnlineChainOutcome({ ...options, fetcher });
  if (!outcome.chain) return null;
  const stream = await openUpstream(outcome.chain.url, options.range, { fetcher, referer: refererFor(outcome.chain.url), timeoutMs: STREAM_TIMEOUT_MS });
  if (stream) return audioResponse(stream, outcome.chain.upstream, outcome.chain.detailEn);
  // 缓存里的直链已失效：作废缓存重新取一次
  invalidateOnlineChain(options);
  const retry = await getOnlineChainOutcome({ ...options, fetcher });
  if (!retry.chain) return null;
  const retryStream = await openUpstream(retry.chain.url, options.range, { fetcher, referer: refererFor(retry.chain.url), timeoutMs: STREAM_TIMEOUT_MS });
  return retryStream ? audioResponse(retryStream, retry.chain.upstream, retry.chain.detailEn) : null;
}

/**
 * 取链归因查询：落雪命中还是网易兜底（前端展示用，与音频请求共享同一个取链 Promise）
 * 取链失败时返回每条线路的原因（notes），页面据此提示"哪条链路没成"，而不是一句"没有可用直链"。
 */
export async function audioAttribution(options: OnlineStreamOptions): Promise<{ upstream: UpstreamKind | 'none'; detail: string }> {
  const outcome = await getOnlineChainOutcome({ ...options });
  if (outcome.chain) return { upstream: outcome.chain.upstream, detail: outcome.chain.detail };
  return { upstream: 'none', detail: outcome.notes.length ? outcome.notes.join('；') : '没有可用直链' };
}

/** 把上游流组装成带来源标记的音频响应（detail 必须是 ASCII：HTTP 头只承载 ASCII） */
export function audioResponse(stream: UpstreamStream, upstream: UpstreamKind, detail = '') {
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Tingyu-Upstream': upstream });
  if (detail) headers.set('X-Tingyu-Detail', detail.slice(0, 240));
  // 上游常带 "audio/mpeg; charset=UTF-8"，Safari 对媒体类型更严，去掉 charset 参数
  const mediaType = stream.contentType.split(';')[0].trim().toLowerCase();
  headers.set('Content-Type', mediaType.startsWith('audio/') ? mediaType : 'audio/mpeg');
  if (stream.status === 206) {
    if (stream.contentRange) headers.set('Content-Range', stream.contentRange);
    if (stream.contentLength) headers.set('Content-Length', stream.contentLength);
    return new Response(stream.body, { status: 206, headers });
  }
  if (stream.contentLength) headers.set('Content-Length', stream.contentLength);
  return new Response(stream.body, { status: 200, headers });
}

/**
 * 播放解析：先本地曲库（编号或歌名匹配），失败后用在线来源的编号。
 * 编号来源优先级：搜索结果里同源同号 → 歌曲自身带的平台编号 → 按歌名+歌手精确匹配。
 */
export async function resolvePlayback(env: MediaEnv, track: Track, onlineResults?: Track[]): Promise<PlaybackResult | null> {
  const catalog = await library(env);
  const match = matchTrack(track, catalog);
  if (match && env.MUSIC) {
    const sample = await env.MUSIC.get(match.key, { range: { offset: 0, length: PROBE_BYTES } });
    if (sample && isAudio(new Uint8Array(await sample.arrayBuffer()))) {
      return { url: '/api/audio?kind=library&key=' + encodeURIComponent(match.key), kind: 'library', matchType: match.source === track.source && match.id === track.id ? '编号匹配' : '歌名匹配' };
    }
  }
  if (externalEnabled(env)) {
    const online = pickOnline(track, onlineResults);
    if (online) {
      // 取链放在播放请求里做（点播放才取链），这里只给出播放地址
      const params = new URLSearchParams({ kind: online.source, id: online.id, br: '320', provider: lxEnabled(env) ? 'lx' : 'direct' });
      if (online.title) params.set('title', online.title.slice(0, 120));
      if (online.artist) params.set('artist', online.artist.slice(0, 120));
      return { url: '/api/audio?' + params.toString(), kind: online.source, matchType: online.matchType };
    }
  }
  return null;
}

/** 在线播放目标：可播放平台（酷我/网易）的歌曲编号与匹配方式 */
type OnlineTarget = { id: string; title: string; artist: string; source: 'kuwo' | 'netease'; matchType: '编号匹配' | '歌名匹配' };

/** 在线播放目标的选取：返回可播放平台（酷我/网易）的歌曲编号与匹配方式 */
function pickOnline(track: Track, results?: Track[]): OnlineTarget | null {
  const usable = (results ?? []).filter((row): row is Track & { source: 'kuwo' | 'netease' } => row.source === 'kuwo' || row.source === 'netease');
  // 1) 搜索结果里同源同号
  const sameId = usable.find(row => row.source === track.source && row.id === track.id);
  if (sameId) return { id: sameId.id, title: sameId.title, artist: sameId.artist, source: sameId.source, matchType: '编号匹配' };
  // 2) 歌曲自身带的是可播放平台编号
  if ((track.source === 'kuwo' || track.source === 'netease') && /^[0-9A-Za-z]{1,40}$/.test(track.id)) {
    return { id: track.id, title: track.title, artist: track.artist, source: track.source, matchType: '编号匹配' };
  }
  // 3) 按歌名+歌手精确匹配（避免同名不同歌）
  const hit = matchSearch(track, usable);
  return hit ? { id: hit.id, title: hit.title, artist: hit.artist, source: hit.source === 'kuwo' ? 'kuwo' : 'netease', matchType: '歌名匹配' } : null;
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
