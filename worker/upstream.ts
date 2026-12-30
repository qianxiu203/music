/**
 * 上游音频访问的底层能力：直链构造、字节验活、按 Range 出流。
 *
 * 取链（落雪竞速、网易/酷我兜底）与出流共用这里的能力，单独成模块是为了让
 * worker/chain.ts（取链竞速与去重）不与 worker/media.ts（出流与播放解析）互相 import。
 *
 * 失败分类：出流与验活的失败都带原因（超时 / 网络异常 / HTTP 状态 / 非音频 / Range 不匹配），
 * 上层据此决定"换来源重取"还是"快速失败"，不再把所有失败都折叠成一个 null。
 */
import type { FailureKind } from '../src/types';

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
export const PROBE_BYTES = 12;

/**
 * workerd 要求 fetch 以 globalThis 为调用者（否则报 Illegal invocation）。
 * 取出来当实例方法调用会丢失 this，这里统一绑定后再用。
 */
export const boundFetch = (fetcher: typeof fetch) => fetcher.bind(globalThis) as typeof fetch;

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

/** 上游直链的 Referer：网易 CDN 对无 Referer 的外链请求可能 403 */
export const refererFor = (url: string) => {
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
  /** 上游忽略了 Range（对 Range 请求回了 200）：代理层要如实按 200 返回 */
  rangeIgnored: boolean;
}

export interface UpstreamOptions {
  fetcher?: typeof fetch;
  referer?: string;
  /** 拿到响应头（含重定向）的请求上限 */
  timeoutMs?: number;
  /** 读首块的上限；缺省与 timeoutMs 相同 */
  firstChunkTimeoutMs?: number;
}

/** 出流失败的分类 */
export type UpstreamFailure =
  | 'request_timeout'   // 拿响应头超时
  | 'first_chunk_timeout' // 拿到响应头但首块迟迟不来
  | 'request_error'     // 网络异常
  | 'http_status'       // 上游返回非 2xx
  | 'non_audio'         // 首块不是音频（HTML/JSON 错误页）
  | 'range_mismatch'    // 206 的 Content-Range 与请求不匹配
  | 'empty_body';       // 没有正文

/** 出流结果：成功给出流与头信息，失败给出分类 */
export type UpstreamOpenResult =
  | { ok: true; stream: UpstreamStream; elapsedMs: number }
  | { ok: false; failure: UpstreamFailure; httpStatus?: number; elapsedMs: number };

/** 解析 Range 请求头：取起始偏移 */
export const rangeStart = (range: string | null): number | null => {
  if (!range) return null;
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  if (match[1]) return Number(match[1]);
  if (match[2]) return null; // bytes=-N：后缀范围，起点由上游决定
  return null;
};

/** 校验 206 的 Content-Range 是否与请求的起始偏移一致 */
const contentRangeMatches = (contentRange: string | null, start: number | null): boolean => {
  if (!contentRange) return false;
  const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/);
  if (!match) return false;
  if (start === null) return true;
  return Number(match[1]) === start;
};

/**
 * 打开上游音频流：透传 Range，校验开头音频魔数（只看状态码会放行网易 VIP 歌曲返回的 404 页面）。
 * 请求超时与首块超时分开计时；失败返回分类，调用方据此决定重取还是快速失败。
 * 返回流、状态与头信息，由调用方组装 Response；非音频或请求失败返回失败分类。
 */
export async function openUpstream(url: string, range: string | null, options: UpstreamOptions = {}): Promise<UpstreamOpenResult> {
  const startedAt = Date.now();
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const controller = new AbortController();
  const requestTimeoutMs = options.timeoutMs ?? 9000;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, requestTimeoutMs);
  try {
    const response = await fetcher(url, {
      headers: { 'user-agent': BROWSER_UA, ...(options.referer ? { referer: options.referer } : {}), ...(range ? { range } : {}) },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (timedOut) return { ok: false, failure: 'request_timeout', elapsedMs: Date.now() - startedAt };
    if (!response.ok) return { ok: false, failure: 'http_status', httpStatus: response.status, elapsedMs: Date.now() - startedAt };
    if (!response.body) return { ok: false, failure: 'empty_body', elapsedMs: Date.now() - startedAt };
    const reader = response.body.getReader();
    // 首块单独计时：拿不到首块说明上游卡住，不能一直占着请求
    const firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? requestTimeoutMs;
    let chunkTimer: ReturnType<typeof setTimeout> | null = null;
    const firstRead = new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      chunkTimer = setTimeout(() => {
        void reader.cancel().catch(() => undefined);
        reject(new Error('first chunk timeout'));
      }, firstChunkTimeoutMs);
      reader.read().then(resolve, reject);
    });
    let first: ReadableStreamReadResult<Uint8Array>;
    try {
      first = await firstRead;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const failure = message.includes('first chunk timeout') || timedOut ? 'first_chunk_timeout' : 'request_error';
      return { ok: false, failure, elapsedMs: Date.now() - startedAt };
    } finally {
      if (chunkTimer) clearTimeout(chunkTimer);
    }
    const bytes = new Uint8Array(first.value ?? []);
    if (!bytes.length) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, failure: 'empty_body', elapsedMs: Date.now() - startedAt };
    }
    if (!isAudio(bytes.subarray(0, PROBE_BYTES))) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, failure: 'non_audio', elapsedMs: Date.now() - startedAt };
    }
    const contentRange = response.headers.get('content-range');
    const status = response.status;
    const requestedStart = rangeStart(range);
    // 206 必须带匹配的 Content-Range：对不上说明上游给的不是我们请求的那一段
    if (status === 206 && !contentRangeMatches(contentRange, requestedStart)) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, failure: 'range_mismatch', httpStatus: status, elapsedMs: Date.now() - startedAt };
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close(); else controller.enqueue(value);
        } catch {
          controller.close();
        }
      },
      cancel() { void reader.cancel().catch(() => undefined); },
    });
    return {
      ok: true,
      elapsedMs: Date.now() - startedAt,
      stream: {
        body,
        status,
        contentType: response.headers.get('content-type') ?? 'audio/mpeg',
        contentRange,
        contentLength: response.headers.get('content-length'),
        finalUrl: response.url || url,
        // 浏览器要了 Range、上游却回了 200：如实按 200 返回，不假装支持分段
        rangeIgnored: range !== null && status === 200,
      } satisfies UpstreamStream,
    };
  } catch {
    return { ok: false, failure: timedOut ? 'request_timeout' : 'request_error', elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

/** 验活结果：成功或带分类的失败 */
export type ProbeResult = { ok: true; status: number; rangeHonored: boolean } | { ok: false; failure: FailureKind };

/**
 * 探活：取开头 12 字节校验音频魔数（MP3/ID3、M4A、FLAC、OGG、WAV）。
 * 非音频（HTML 假链、VIP 404 页、空响应）一律判定失败，调用方立即降级到下一条线路。
 * 失败带分类：超时 / 非音频 / 状态异常，调用方据此归因与统计。
 */
export async function probeAudio(url: string, options: UpstreamOptions = {}): Promise<ProbeResult> {
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 7000);
  try {
    const response = await fetcher(url, {
      headers: { 'user-agent': BROWSER_UA, ...(options.referer ? { referer: options.referer } : {}), range: 'bytes=0-11' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (timedOut) return { ok: false, failure: 'probe_timeout' };
    if (!response.ok || !response.body) return { ok: false, failure: 'probe_status' };
    const reader = response.body.getReader();
    let first: ReadableStreamReadResult<Uint8Array>;
    try {
      first = await reader.read();
    } catch {
      return { ok: false, failure: timedOut ? 'probe_timeout' : 'request_error' };
    }
    const bytes = new Uint8Array(first.value ?? []);
    await reader.cancel().catch(() => undefined);
    if (!bytes.length) return { ok: false, failure: 'probe_non_audio' };
    if (bytes.length < 4 || !isAudio(bytes.subarray(0, PROBE_BYTES))) return { ok: false, failure: 'probe_non_audio' };
    return { ok: true, status: response.status, rangeHonored: response.status === 206 };
  } catch {
    return { ok: false, failure: timedOut ? 'probe_timeout' : 'request_error' };
  } finally {
    clearTimeout(timer);
  }
}
