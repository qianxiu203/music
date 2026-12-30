import { externalLyrics, matchSearch, matchTrack } from './catalog';
import { getOnlineChainOutcome, invalidateOnlineChain, type OnlineChainOptions, type UpstreamKind } from './chain';
import type { FailureKind, LyricsResult, PlaybackResult, Track } from '../src/types';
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
/** 首块单独的超时（毫秒）：上游连首字节都不给就快速失败 */
const STREAM_FIRST_CHUNK_TIMEOUT_MS = 4000;
/** 开流失败后重取链的预算上限（毫秒）：重取必须有界，不能再吃满 8s */
const REFETCH_BUDGET_MS = 2500;
/** 换来源重取的预算上限（毫秒） */
const ALTERNATE_BUDGET_MS = 2500;

/** 出流结果：成功给出响应，失败给出分类与说明 */
export type StreamResult =
  | { ok: true; response: Response }
  | { ok: false; failure: FailureKind; detail: string };

/** 开流失败里哪些属于"上游/连接故障"：这类值得再取一次链 */
const recoverable = (failure: string): boolean =>
  failure === 'request_timeout' || failure === 'first_chunk_timeout' || failure === 'request_error';

/** 开流失败分类 → 对外暴露的失败分类 */
const streamFailureKind = (failure: string): FailureKind => {
  switch (failure) {
    case 'request_timeout': return 'request_timeout';
    case 'first_chunk_timeout': return 'request_timeout';
    case 'request_error': return 'request_error';
    case 'http_status': return 'http_error';
    case 'non_audio': return 'probe_non_audio';
    case 'range_mismatch': return 'probe_status';
    default: return 'unknown';
  }
};

/**
 * 在线播放：取链（injahow 与落雪双源竞速，失败降级网易 outer）后按浏览器的 Range 出流。
 *
 * 开流失败的处理（计划：一次且有界的重取）：
 *   - 上游/连接故障（超时、网络异常）：作废这一条链，重新取一次（有界 2500ms）再开一次；
 *   - 4xx / 非音频 / Range 不匹配：同一来源不再重试，换备用来源再试一次，仍失败就快速失败。
 */
export async function streamOnlineAudio(options: OnlineStreamOptions): Promise<StreamResult> {
  const fetcher = boundFetch(options.fetcher ?? fetch);
  // 取链与归因接口共用同一个 in-flight Promise：同一首歌同一时刻只取一次链
  const outcome = await getOnlineChainOutcome({ ...options, fetcher });
  if (!outcome.chain) {
    return { ok: false, failure: outcome.failure ?? 'no_match', detail: outcome.notes.join('；') || '没有可用直链' };
  }

  const opened = await openUpstream(outcome.chain.url, options.range, {
    fetcher,
    referer: refererFor(outcome.chain.url),
    timeoutMs: STREAM_TIMEOUT_MS,
    firstChunkTimeoutMs: STREAM_FIRST_CHUNK_TIMEOUT_MS,
  });
  if (opened.ok) {
    return { ok: true, response: audioResponse(opened.stream, outcome.chain.upstream, outcome.chain.detailEn) };
  }

  // 缓存里的直链已失效：作废这一条链（不动全局缓存）
  invalidateOnlineChain(options);

  if (recoverable(opened.failure)) {
    // 可恢复的上游故障：重取一次链，预算有界
    const retry = await getOnlineChainOutcome({ ...options, fetcher, budgetMs: REFETCH_BUDGET_MS });
    if (retry.chain) {
      const reopened = await openUpstream(retry.chain.url, options.range, {
        fetcher,
        referer: refererFor(retry.chain.url),
        timeoutMs: STREAM_TIMEOUT_MS,
        firstChunkTimeoutMs: STREAM_FIRST_CHUNK_TIMEOUT_MS,
      });
      if (reopened.ok) {
        return { ok: true, response: audioResponse(reopened.stream, retry.chain.upstream, retry.chain.detailEn) };
      }
      return { ok: false, failure: streamFailureKind(reopened.failure), detail: '重取链后仍无法出流：' + reopened.failure };
    }
    return { ok: false, failure: retry.failure ?? streamFailureKind(opened.failure), detail: retry.notes.join('；') || '重取链没有可用直链' };
  }

  // 明确不是连接问题的失败（4xx / 非音频）：同一来源不再重试，换备用来源试一次
  const alternate = alternateOptions(options, outcome.chain.upstream);
  if (alternate) {
    const backup = await getOnlineChainOutcome({ ...alternate, fetcher, budgetMs: ALTERNATE_BUDGET_MS });
    if (backup.chain) {
      const backupOpen = await openUpstream(backup.chain.url, options.range, {
        fetcher,
        referer: refererFor(backup.chain.url),
        timeoutMs: STREAM_TIMEOUT_MS,
        firstChunkTimeoutMs: STREAM_FIRST_CHUNK_TIMEOUT_MS,
      });
      if (backupOpen.ok) {
        return { ok: true, response: audioResponse(backupOpen.stream, backup.chain.upstream, backup.chain.detailEn) };
      }
      return { ok: false, failure: streamFailureKind(backupOpen.failure), detail: '备用来源也没有可出的音频：' + backupOpen.failure };
    }
    return { ok: false, failure: backup.failure ?? streamFailureKind(opened.failure), detail: backup.notes.join('；') || '备用来源没有可用直链' };
  }

  return { ok: false, failure: streamFailureKind(opened.failure), detail: '无法出流：' + opened.failure };
}

/** 备用来源：落雪线路失败就换 injahow/兜底直链，injahow 失败就换落雪（各只试一次） */
function alternateOptions(options: OnlineStreamOptions, upstream: UpstreamKind): OnlineStreamOptions | null {
  if (upstream === 'lx') return { ...options, useLx: false, useInjahow: options.useInjahow !== false };
  if (upstream === 'injahow') return { ...options, useLx: true, useInjahow: false };
  // 兜底直链（网易 outer / 酷我直链）失败：没有别的来源了，快速失败
  return null;
}

/**
 * 取链归因查询：落雪命中还是网易兜底（前端展示用，与音频请求共享同一个取链 Promise）
 * 取链失败时返回每条线路的原因（notes）与失败分类，页面据此提示"哪条链路没成"。
 */
export async function audioAttribution(options: OnlineStreamOptions): Promise<{ upstream: UpstreamKind | 'none'; detail: string; failure?: FailureKind }> {
  const outcome = await getOnlineChainOutcome({ ...options });
  if (outcome.chain) return { upstream: outcome.chain.upstream, detail: outcome.chain.detail };
  return { upstream: 'none', detail: outcome.notes.length ? outcome.notes.join('；') : '没有可用直链', failure: outcome.failure };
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
