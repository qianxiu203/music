import { describe, expect, it } from 'vitest';
import { INJAHOW_ENDPOINT, injahowUrl, resolveInjahowUrl } from '../worker/injahow';
import { injahowEnabled, lxEnabled } from '../worker/media';

/** 302 + Location：injahow 有可用链接时的真实响应形态 */
const redirectFetcher = (async (input: RequestInfo | URL) => {
  const request = String(input);
  if (!request.startsWith(INJAHOW_ENDPOINT)) return new Response('blocked', { status: 403 });
  return new Response(null, { status: 302, headers: { location: 'https://m801.music.126.net/20261230/song.mp3' } });
}) as unknown as typeof fetch;

/** 200 + 空正文：injahow 没有可用链接（版权限制）时的真实响应形态 */
const emptyFetcher = (async () => new Response('<html><head></head><body></body></html>', {
  status: 200,
  headers: { 'content-type': 'text/html' },
})) as unknown as typeof fetch;

/** 200 + 正文里带链接：部分情况下 meting 直接把链接写在正文里 */
const bodyLinkFetcher = (async () => new Response('<a href="https://m702.music.126.net/20261230/other.mp3">播放</a>', {
  status: 200,
  headers: { 'content-type': 'text/html' },
})) as unknown as typeof fetch;

/** 永不返回的假上游：只在被 abort 时结束 */
const hangFetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
})) as unknown as typeof fetch;

describe('injahow 取链地址', () => {
  it('拼出 meting 请求地址（只接网易）', () => {
    const url = new URL(injahowUrl('190072'));
    expect(url.origin + url.pathname).toBe('https://api.injahow.cn/meting/');
    expect(url.searchParams.get('type')).toBe('url');
    expect(url.searchParams.get('server')).toBe('netease');
    expect(url.searchParams.get('id')).toBe('190072');
  });
});

describe('injahow 取链', () => {
  it('302 重定向时取出 CDN 直链', async () => {
    const result = await resolveInjahowUrl({ id: '190072', fetcher: redirectFetcher });
    expect(result?.url).toBe('https://m801.music.126.net/20261230/song.mp3');
    expect(typeof result?.elapsedMs).toBe('number');
  });

  it('没有可用链接时返回 null', async () => {
    expect(await resolveInjahowUrl({ id: '190072', fetcher: emptyFetcher })).toBeNull();
  });

  it('正文里带链接时也能取出', async () => {
    const result = await resolveInjahowUrl({ id: '190072', fetcher: bodyLinkFetcher });
    expect(result?.url).toBe('https://m702.music.126.net/20261230/other.mp3');
  });

  it('请求超时后返回 null', async () => {
    const startedAt = Date.now();
    const result = await resolveInjahowUrl({ id: '190072', fetcher: hangFetcher, timeoutMs: 60 });
    expect(result).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('外部取消后返回 null', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = await resolveInjahowUrl({ id: '190072', fetcher: hangFetcher, signal: controller.signal, timeoutMs: 2000 });
    expect(result).toBeNull();
  });

  it('上游异常时返回 null（交给上层换来源）', async () => {
    const broken = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    expect(await resolveInjahowUrl({ id: '190072', fetcher: broken })).toBeNull();
  });
});

describe('音源开关', () => {
  it('injahow 默认开启，可用 INJAHOW_SOURCE=disabled 关闭', () => {
    expect(injahowEnabled({})).toBe(true);
    expect(injahowEnabled({ INJAHOW_SOURCE: 'injahow_meting' })).toBe(true);
    expect(injahowEnabled({ INJAHOW_SOURCE: 'disabled' })).toBe(false);
    // 外部音频整体关闭时，injahow 也随之关闭
    expect(injahowEnabled({ ALLOW_EXTERNAL_AUDIO: 'false' })).toBe(false);
  });

  it('落雪开关保持原有语义', () => {
    expect(lxEnabled({})).toBe(true);
    expect(lxEnabled({ LX_SOURCE: 'disabled' })).toBe(false);
    expect(lxEnabled({ ALLOW_EXTERNAL_AUDIO: 'false' })).toBe(false);
  });
});
