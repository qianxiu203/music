import { beforeEach, describe, expect, it } from 'vitest';
import { resetOnlineChainCache } from '../worker/chain';
import { audioAttribution, audioResponse, streamOnlineAudio, type OnlineStreamOptions } from '../worker/media';
import type { InjahowOutcome } from '../worker/injahow';
import type { LxResolveOptions, LxResolveResult } from '../worker/lx/lx-runtime';

/** 最小可用 MP3：ID3 头 + MPEG 帧 */
function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = new Uint8Array(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = new Uint8Array(417 * 4);
  for (let i = 0; i < 4; i++) frames.set(frame, i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0); mp3.set(frames, header.length);
  return mp3;
}

const audioBytes = tinyMp3();

/**
 * 可控上游：
 *   - 带 Range 的请求（字节验活）返回音频字节；
 *   - 不带 Range 的请求（真正出流）按 openStatus 的设定返回。
 */
type FetcherOptions = { openStatus?: number };

const makeFetcher = (options: FetcherOptions = {}) => {
  const state = { probes: 0, opens: 0 };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    if (range) {
      state.probes += 1;
      return new Response(audioBytes.slice(0, 12), {
        status: 206,
        headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length },
      });
    }
    state.opens += 1;
    const status = options.openStatus ?? 200;
    if (status >= 400) return new Response('nope', { status });
    return new Response(audioBytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }) as unknown as typeof fetch;
  return { fetcher, state };
};

/** 全拒绝的上游：任何一条链路都拿不到音频 */
const blockedFetcher = (async () => new Response('blocked', { status: 403 })) as unknown as typeof fetch;

/** 落雪取链替身：固定返回同一个直链 */
const lxHit = (url: string) => async (options: LxResolveOptions): Promise<LxResolveResult> => ({
  url,
  platform: options.platform,
  quality: options.quality,
  elapsedMs: 5,
  declaredSources: {},
});

/** injahow 取链替身：固定答复没有版权链 */
const injahowEmpty = async (): Promise<InjahowOutcome> => ({ status: 'empty', elapsedMs: 5, failure: 'empty' });

const baseOptions: OnlineStreamOptions = {
  kind: 'netease', id: 'media-1', br: '320', useLx: true, useInjahow: false, range: null,
};

beforeEach(() => {
  resetOnlineChainCache();
});

describe('出流响应头', () => {
  it('维持 Accept-Ranges、Content-Range 与音频 Content-Type', () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(audioBytes); controller.close(); } });
    const response = audioResponse({
      body,
      status: 206,
      contentType: 'audio/mpeg; charset=UTF-8',
      contentRange: 'bytes 0-11/' + audioBytes.length,
      contentLength: '12',
      finalUrl: 'https://cdn.test/a.mp3',
      rangeIgnored: false,
    }, 'lx', 'lx 320k hit');
    expect(response.status).toBe(206);
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Range')).toBe('bytes 0-11/' + audioBytes.length);
    expect(response.headers.get('Content-Length')).toBe('12');
    expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(response.headers.get('X-Tingyu-Upstream')).toBe('lx');
  });
});

describe('取链失败时快速失败', () => {
  it('没有可用直链时不发起上游请求，并透传失败分类', async () => {
    let opens = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      if (range) return new Response('nope', { status: 403 });
      opens += 1;
      return new Response('blocked', { status: 403 });
    }) as unknown as typeof fetch;
    const result = await streamOnlineAudio({
      ...baseOptions, id: 'media-fail',
      fetcher,
      lxResolve: async () => null,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('lx_no_match');
    expect(result.ok === false && result.detail).toContain('没有可用直链');
    expect(opens).toBe(0);
  });

  it('归因接口给出同一份失败分类', async () => {
    const attribution = await audioAttribution({
      ...baseOptions, id: 'media-attr-fail',
      fetcher: blockedFetcher,
      lxResolve: async () => null,
    });
    expect(attribution.upstream).toBe('none');
    expect(attribution.failure).toBe('lx_no_match');
  });
});

describe('开流失败后的有界重取', () => {
  it('上游连接故障时重取一次链，重取仍有界', async () => {
    // 验活（带 Range）成功，真正出流（不带 Range）抛网络异常
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      if (range) return new Response(audioBytes.slice(0, 12), { status: 206, headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length } });
      throw new Error('network down');
    }) as unknown as typeof fetch;
    const result = await streamOnlineAudio({
      ...baseOptions, id: 'media-refetch',
      fetcher,
      lxResolve: lxHit('https://cdn.test/lx.mp3'),
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('request_error');
    expect(result.ok === false && result.detail).toContain('重取链后仍无法出流');
  });
});

describe('开流失败后的换来源', () => {
  it('上游明确拒绝时不重试同一来源，换备用来源再试一次', async () => {
    const { fetcher, state } = makeFetcher({ openStatus: 404 });
    const result = await streamOnlineAudio({
      ...baseOptions, id: 'media-alternate', useInjahow: true,
      fetcher,
      lxResolve: lxHit('https://cdn.test/lx.mp3'),
      injahowResolve: injahowEmpty,
    });
    // 备用来源（网易 outer 兜底）也用同一个 fetcher：404 依旧失败，最终快速失败
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('http_error');
    // 同一来源只开流一次（第一次失败后换来源，不重复打同一来源）
    expect(state.opens).toBeLessThanOrEqual(2);
  });

  it('备用来源可用时能出流', async () => {
    // cdn.test 出流 404，网易 outer 兜底可以出流
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get('range');
      if (range) return new Response(audioBytes.slice(0, 12), { status: 206, headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length } });
      if (url.startsWith('https://cdn.test/')) return new Response('nope', { status: 404 });
      return new Response(audioBytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    }) as unknown as typeof fetch;
    const result = await streamOnlineAudio({
      ...baseOptions, id: 'media-alternate-ok', useInjahow: true,
      fetcher,
      lxResolve: lxHit('https://cdn.test/lx.mp3'),
      injahowResolve: injahowEmpty,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.response.status).toBe(200);
    expect(result.ok && result.response.headers.get('X-Tingyu-Upstream')).toBe('outer');
  });
});

describe('出流与归因共享同一次取链', () => {
  it('同一首歌并发请求只取一次链', async () => {
    const { fetcher } = makeFetcher();
    const calls: number[] = [];
    const options: OnlineStreamOptions = {
      ...baseOptions, id: 'media-shared',
      fetcher,
      lxResolve: async lxOptions => { calls.push(1); return lxHit('https://cdn.test/lx.mp3')(lxOptions); },
    };
    const [stream, attribution] = await Promise.all([
      streamOnlineAudio({ ...options, range: 'bytes=0-11' }),
      audioAttribution({ ...options, range: null }),
    ]);
    expect(stream.ok).toBe(true);
    expect(attribution.upstream).toBe('lx');
    // 两条音质线路各取一次，两个接口共用同一次取链
    expect(calls.length).toBe(2);
  });
});
