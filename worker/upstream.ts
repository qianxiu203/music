/**
 * 上游音频访问的底层能力：直链构造、字节验活、按 Range 出流。
 *
 * 取链（落雪竞速、网易/酷我兜底）与出流共用这里的能力，单独成模块是为了让
 * worker/chain.ts（取链竞速与去重）不与 worker/media.ts（出流与播放解析）互相 import。
 */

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
}

export interface UpstreamOptions {
  fetcher?: typeof fetch;
  referer?: string;
  timeoutMs?: number;
}

/**
 * 打开上游音频流：透传 Range，校验开头音频魔数（只看状态码会放行网易 VIP 歌曲返回的 404 页面）。
 * 返回流、状态与头信息，由调用方组装 Response；非音频或请求失败返回 null。
 */
export async function openUpstream(url: string, range: string | null, options: UpstreamOptions = {}) {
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

/**
 * 探活：取开头 12 字节校验音频魔数（MP3/ID3、M4A、FLAC、OGG、WAV）。
 * 非音频（HTML 假链、VIP 404 页、空响应）一律判定失败，调用方立即降级到下一条线路。
 */
export async function probeAudio(url: string, options: UpstreamOptions = {}): Promise<boolean> {
  const fetcher = boundFetch(options.fetcher ?? fetch);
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
