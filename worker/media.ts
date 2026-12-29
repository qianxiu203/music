import { externalLyrics, matchSearch, matchTrack, searchNetease } from './catalog';
import { sourceLabel, type LyricsResult, type PlaybackResult, type Track } from '../src/types';
import { lxFallbackQuality, lxPlatform, lxQuality, resolveLxUrl } from './lx/lx-runtime';

export type LibraryTrack = Track & { key: string; lyrics?: string };
export type MediaEnv = { MUSIC?: R2Bucket; ALLOW_EXTERNAL_AUDIO?: string; LX_SOURCE?: string };

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PROBE_BYTES = 12;

export const externalEnabled = (env: MediaEnv) => env.ALLOW_EXTERNAL_AUDIO !== 'false';

/**
 * workerd 要求 fetch 以 globalThis 为调用者（否则报 Illegal invocation）。
 * 取出来当实例方法调用会丢失 this，这里统一绑定后再用。
 */
const boundFetch = (fetcher: typeof fetch) => fetcher.bind(globalThis) as typeof fetch;

/** 落雪音源开关：默认开启（外部音频允许时），LX_SOURCE=disabled 可整体关掉 */
export const lxEnabled = (env: MediaEnv) => externalEnabled(env) && String(env.LX_SOURCE ?? 'pdone_allinone') !== 'disabled';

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

/** 音频格式识别（字节验活用）：MP3/ID3、M4A、FLAC、OGG、WAV；HTML/JSON 错误页返回 null */
export function detectAudioKind(bytes: Uint8Array): 'mp3' | 'm4a' | 'flac' | 'ogg' | 'wav' | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x3c) return null;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'mp3';
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'm4a';
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'ogg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'wav';
  return null;
}

/** 在线播放来源：酷我官方 anti.s 直链、网易 outer 分享链。QQ 编号需登录态才能解析，未配置时只能靠歌名匹配。 */
export const upstreamUrl = (kind: 'kuwo' | 'netease', id: string) => kind === 'kuwo'
  ? 'https://antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_' + encodeURIComponent(id) + '&response=res&format=mp3&br=128kmp3'
  : 'https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(id);

const upstreamReferer = (kind: 'kuwo' | 'netease') => kind === 'kuwo' ? 'https://www.kuwo.cn/' : 'https://music.163.com/';

/** 上游直链的 Referer：网易 CDN 对无 Referer 的外链请求可能 403 */
const refererFor = (url: string) => {
  try {
    const host = new URL(url).hostname;
    if (/(^|\.)music\.126\.net$/i.test(host) || host === 'music.163.com') return 'https://music.163.com/';
    if (/(^|\.)kuwo\.cn$/i.test(host)) return 'https://www.kuwo.cn/';
  } catch { /* 忽略非法 URL */ }
  return '';
};

export interface UpstreamStream {
  body: ReadableStream<Uint8Array>;
  status: number;
  contentType: string;
  contentRange: string | null;
  contentLength: string | null;
  finalUrl: string;
}

/**
 * 打开上游音频流：透传 Range，校验开头音频魔数（只看状态码会放行网易 VIP 歌曲返回的 404 页面）。
 * 返回流、状态与头信息，由调用方组装 Response；非音频或请求失败返回 null。
 */
export async function openUpstream(url: string, range: string | null, options: { fetcher?: typeof fetch; referer?: string; timeoutMs?: number } = {}) {
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 9000);
  try {
    const response = await fetcher(url, {
      headers: { 'user-agent': BROWSER_UA, ...(options.referer ? { referer: options.referer } : {}), ...(range ? { range } : {}) },
      redirect: 'follow',
      signal: controller.signal,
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
      finalUrl: response.url || url,
    } satisfies UpstreamStream;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 在线音频的实际来源标记：落雪命中 / 网易 outer 兜底 / 平台直链 */
export type UpstreamKind = 'lx' | 'outer' | 'kuwo' | 'netease';

/** 取链结果：上游直链 + 来源归因 + 过程说明（detail 为中文说明，detailEn 为 ASCII 版，用于 HTTP 头） */
export type OnlineChain = { url: string; upstream: UpstreamKind; detail: string; detailEn: string };

export interface OnlineStreamOptions {
  /** 平台来源 */
  kind: 'kuwo' | 'netease' | 'qq';
  /** 平台歌曲编号 */
  id: string;
  /** 音质：128 / 320 */
  br: string;
  /** 歌名（兜底找网易编号时用） */
  title?: string;
  /** 歌手（兜底找网易编号时用） */
  artist?: string;
  /** 浏览器传来的 Range */
  range: string | null;
  /** 是否启用落雪取链 */
  useLx: boolean;
  fetcher?: typeof fetch;
  log?: (message: string, ...rest: unknown[]) => void;
}

/**
 * 探活：取开头 12 字节校验音频魔数（MP3/ID3、M4A、FLAC、OGG、WAV）。
 * 非音频（HTML 假链、VIP 404 页、空响应）一律判定失败，调用方立即降级到下一条线路。
 */
async function probeAudio(url: string, options: { fetcher: typeof fetch; referer?: string; timeoutMs?: number }): Promise<boolean> {
  const fetcher = boundFetch(options.fetcher);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 7000);
  try {
    const response = await fetcher(url, {
      headers: { 'user-agent': BROWSER_UA, ...(options.referer ? { referer: options.referer } : {}), range: 'bytes=0-11' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok || !response.body) return false;
    const reader = response.body.getReader();
    const first = new Uint8Array((await reader.read()).value ?? []);
    await reader.cancel();
    return first.length >= 4 && isAudio(first.subarray(0, PROBE_BYTES));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 在线取链：落雪 → 网易 outer → 平台直链，逐条字节验活。
 * 落雪命中即返回；落雪失败降级网易 outer（外链分享地址），仍不可用再退到平台直链。
 */
async function resolveChain(options: OnlineStreamOptions, rawFetcher: typeof fetch): Promise<OnlineChain | null> {
  const fetcher = boundFetch(rawFetcher);
  const startedAt = Date.now();
  const notes: string[] = [];

  if (options.useLx) {
    const platform = lxPlatform(options.kind);
    if (platform) {
      const quality = lxQuality(options.br);
      const attempts: Array<'128k' | '320k'> = quality === '320k' ? ['320k', '128k'] : ['128k'];
      for (const attempt of attempts) {
        const result = await resolveLxUrl({
          platform,
          id: options.id,
          quality: attempt,
          title: options.title,
          artist: options.artist,
          log: options.log,
          fetchImpl: fetcher,
        });
        if (!result) {
          notes.push('落雪 ' + attempt + ' 无链');
          continue;
        }
        if (!await probeAudio(result.url, { fetcher, referer: refererFor(result.url) })) {
          notes.push('落雪 ' + attempt + ' 字节验活失败');
          continue;
        }
        const totalMs = Date.now() - startedAt;
        const detail = notes.concat('落雪 ' + attempt + ' 命中（取链 ' + result.elapsedMs + 'ms）').join('；')
          + '；总耗时 ' + totalMs + 'ms';
        // HTTP 头只能放 ASCII，中文说明去掉非 ASCII 字符后保留序号与音质标记
        const parts = notes.map((note, index) => (index + ': ' + note.replace(/[^\x20-\x7e]+/g, '')).trim())
          .filter(Boolean);
        parts.push('lx ' + attempt + ' hit', 'chain ' + result.elapsedMs + 'ms', 'total ' + totalMs + 'ms');
        const detailEn = parts.join('; ');
        return { url: result.url, upstream: 'lx', detail, detailEn };
      }
    } else {
      notes.push('平台 ' + options.kind + ' 暂不支持落雪取链');
    }
  }

  // 落雪失败 → 网易 outer 兜底
  let neteaseId = options.kind === 'netease' ? options.id : '';
  if (!neteaseId && (options.title || options.artist)) {
    const found = await searchNetease((options.title + ' ' + (options.artist ?? '')).trim(), fetcher).catch(() => [] as Track[]);
    const hit = matchSearch({ id: '', title: options.title ?? '', artist: options.artist ?? '', source: 'netease' }, found);
    if (hit) neteaseId = hit.id;
  }
  if (neteaseId) {
    const url = upstreamUrl('netease', neteaseId);
    if (await probeAudio(url, { fetcher, referer: 'https://music.163.com/', timeoutMs: 9000 })) {
      return {
        url,
        upstream: 'outer',
        detail: notes.concat('网易 outer 兜底 id=' + neteaseId).join('；'),
        detailEn: 'fallback netease outer id=' + neteaseId,
      };
    }
    notes.push('网易 outer 字节验活失败');
  }
  // 平台直链兜底（酷我 anti.s）
  if (options.kind === 'kuwo') {
    const url = upstreamUrl('kuwo', options.id);
    if (await probeAudio(url, { fetcher, referer: 'https://www.kuwo.cn/', timeoutMs: 9000 })) {
      return {
        url,
        upstream: 'kuwo',
        detail: notes.concat('酷我直链兜底').join('；'),
        detailEn: 'fallback kuwo direct',
      };
    }
    notes.push('酷我直链字节验活失败');
  }
  return null;
}

/**
 * 取链结果缓存：同一首歌短时间内复用，避免"前端归因查询"与"音频请求"重复解析。
 * 缓存的是解析过程（Promise），并发请求共享同一次取链。
 */
const chainCache = new Map<string, { chain: Promise<OnlineChain | null>; expiresAt: number }>();
const CHAIN_TTL_MS = 90_000;

const chainKey = (options: OnlineStreamOptions) => [
  options.kind, options.id, options.br, options.title ?? '', options.artist ?? '', options.useLx ? 'lx' : 'direct',
].join('|');

function cachedChain(options: OnlineStreamOptions, fetcher: typeof fetch): Promise<OnlineChain | null> {
  const key = chainKey(options);
  const hit = chainCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.chain;
  const chain = resolveChain(options, fetcher).catch(() => null);
  chainCache.set(key, { chain, expiresAt: Date.now() + CHAIN_TTL_MS });
  return chain;
}

/**
 * 在线播放：取链（落雪优先，失败降级网易 outer）后按浏览器的 Range 出流。
 * 取链只在点播放时发生；直链在出流前再做一次字节验活，失效时重新取链。
 */
export async function streamOnlineAudio(options: OnlineStreamOptions): Promise<Response | null> {
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const chain = await cachedChain(options, fetcher);
  if (!chain) return null;
  const stream = await openUpstream(chain.url, options.range, { fetcher, referer: refererFor(chain.url), timeoutMs: 9000 });
  if (stream) return audioResponse(stream, chain.upstream, chain.detailEn);
  // 缓存里的直链已失效：丢掉缓存重新取一次
  chainCache.delete(chainKey(options));
  const retry = await cachedChain(options, fetcher);
  if (!retry) return null;
  const retryStream = await openUpstream(retry.url, options.range, { fetcher, referer: refererFor(retry.url), timeoutMs: 9000 });
  return retryStream ? audioResponse(retryStream, retry.upstream, retry.detailEn) : null;
}

/** 取链归因查询：落雪命中还是网易兜底（前端展示用，复用缓存里的取链结果） */
export async function audioAttribution(options: OnlineStreamOptions): Promise<{ upstream: UpstreamKind | 'none'; detail: string }> {
  const chain = await cachedChain(options, options.fetcher ?? fetch);
  return chain ? { upstream: chain.upstream, detail: chain.detail } : { upstream: 'none', detail: '没有可用直链' };
}

/** 把上游流组装成带来源标记的音频响应（detail 必须是 ASCII：HTTP 头只承载 ASCII） */
export function audioResponse(stream: UpstreamStream, upstream: UpstreamKind, detail = '') {
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Tingyu-Upstream': upstream });
  if (detail) headers.set('X-Tingyu-Detail', detail.slice(0, 240));
  headers.set('Content-Type', stream.contentType.startsWith('audio/') ? stream.contentType : 'audio/mpeg');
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
