import { beforeEach, describe, expect, it } from 'vitest';
import {
  CHAIN_BUDGET_MS,
  FAILURE_COOLDOWN_MS,
  INJAHOW_ATTEMPTS,
  INJAHOW_BUDGET_MS,
  INJAHOW_HEDGE_DELAY_MS,
  INJAHOW_REQUEST_MS,
  NEGATIVE_TTL_NO_MATCH_MS,
  NEGATIVE_TTL_SERVER_ERROR_MS,
  NEGATIVE_TTL_TRANSIENT_MS,
  PREFER_QUALITY_WINDOW_MS,
  PROBE_TIMEOUT_MS,
  chainKey,
  failureKey,
  getOnlineChain,
  getOnlineChainOutcome,
  negativeTtlMs,
  resetOnlineChainCache,
  resolveOnlineChain,
  resolveOnlineChainOutcome,
  type OnlineChainOptions,
} from '../worker/chain';
import { audioAttribution, streamOnlineAudio } from '../worker/media';
import type { InjahowOutcome } from '../worker/injahow';
import type { LxResolveOptions, LxResolveResult } from '../worker/lx/lx-runtime';

/** 最小可用 MP3：ID3 头 + MPEG 帧 */
function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = new Uint8Array(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = new Uint8Array(417 * 10);
  for (let i = 0; i < 10; i++) frames.set(frame, i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0); mp3.set(frames, header.length);
  return mp3;
}

const audioBytes = tinyMp3();

/** 可取消的等待：竞速落败的线路靠 abort 提前结束 */
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * 假上游：
 *   - 音频 CDN 返回音频字节（支持 Range）
 *   - html.test 返回 200 的 HTML 页面（模拟"能访问但不是音频"的假链）
 *   - 其余一律拒绝
 */
const fakeFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const range = new Headers(init?.headers).get('range');
  if (url.startsWith('https://cdn.test/') || url.startsWith('https://music.163.com/song/media/outer/url')) {
    const body = range ? audioBytes.slice(0, 12) : audioBytes;
    return new Response(body, {
      status: range ? 206 : 200,
      headers: { 'content-type': 'audio/mpeg', ...(range ? { 'content-range': 'bytes 0-11/' + audioBytes.length } : {}) },
    });
  }
  if (url.startsWith('https://html.test/')) {
    return new Response('<html><body>该链接不是音频</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  }
  return new Response('blocked', { status: 403 });
}) as unknown as typeof fetch;

/** 全拒绝的假上游：用于验证"确实没有任何链路"的场景 */
const blockedFetcher = (async () => new Response('blocked', { status: 403 })) as unknown as typeof fetch;

/** 只放行音频 CDN 的假上游：落雪链路可用，网易 outer 兜底不可用 */
const cdnOnlyFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const range = new Headers(init?.headers).get('range');
  if (url.startsWith('https://cdn.test/')) {
    const body = range ? audioBytes.slice(0, 12) : audioBytes;
    return new Response(body, { status: range ? 206 : 200, headers: { 'content-type': 'audio/mpeg' } });
  }
  return new Response('blocked', { status: 403 });
}) as unknown as typeof fetch;

/** 慢上游：延迟 delayMs 后才响应，abort 时立刻结束（用于超时分类） */
const slowFetcher = (delayMs: number) => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
  if (url.startsWith('https://cdn.test/')) return new Response(audioBytes.slice(0, 12), { status: 206, headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length } });
  return new Response('blocked', { status: 403 });
}) as unknown as typeof fetch;

/** 构造一个落雪取链替身：按音质返回不同结果，并记录调用顺序与调用时刻 */
function lxStub(handlers: Record<string, (options: LxResolveOptions) => Promise<LxResolveResult | null>>) {
  const calls: string[] = [];
  const platforms: string[] = [];
  const times: number[] = [];
  const startedAt = Date.now();
  const resolve = async (options: LxResolveOptions) => {
    calls.push(options.quality);
    platforms.push(options.platform);
    times.push(Date.now() - startedAt);
    const handler = handlers[options.quality];
    return handler ? handler(options) : null;
  };
  return { calls, platforms, times, resolve };
}

/** injahow 取链替身的入参 */
type InjahowInput = { id: string; timeoutMs: number; fetcher: typeof fetch; signal: AbortSignal };

/** 构造一个 injahow 取链替身：记录调用次数与调用时刻 */
function injahowStub(handler: (options: InjahowInput) => Promise<InjahowOutcome>) {
  const calls: number[] = [];
  const startedAt = Date.now();
  const resolve = async (options: InjahowInput) => {
    calls.push(Date.now() - startedAt);
    return handler(options);
  };
  return { calls, resolve };
}

/** injahow 命中：模拟一次网络往返后给出 CDN 直链 */
const injahowHit = (url: string) => async (options: InjahowInput): Promise<InjahowOutcome> => {
  await sleep(30, options.signal);
  return { status: 'ok', url, elapsedMs: 30 };
};

/** injahow 一直没有真链：直到被中止才结束（模拟 meting 迟迟不给链接） */
const injahowSilent = async (options: InjahowInput): Promise<InjahowOutcome> => {
  await sleep(10_000, options.signal);
  return { status: 'cancelled', elapsedMs: 10_000, failure: 'cancelled' };
};

/** injahow 明确答复没有版权链（200 空正文） */
const injahowEmpty = async (): Promise<InjahowOutcome> => ({ status: 'empty', elapsedMs: 12, failure: 'empty' });

const hit = (url: string) => (async (options: LxResolveOptions): Promise<LxResolveResult> => ({
  url,
  platform: options.platform,
  quality: options.quality,
  elapsedMs: 5,
  declaredSources: {},
}));

/** 基础选项：默认只走落雪（injahow 由双源用例单独打开） */
const baseOptions: OnlineChainOptions = { kind: 'netease', id: 'unit-1', br: '320', useLx: true, useInjahow: false, fetcher: fakeFetcher };

beforeEach(() => {
  resetOnlineChainCache();
});

describe('320k / 128k 并行竞速', () => {
  it('备选音质先到链时先用备选音质，320k 不拖住首播', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(2500, options.signal); return null; },
      '128k': hit('https://cdn.test/128.mp3'),
    });
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'race-128-first', lxResolve: stub.resolve });
    const elapsed = Date.now() - startedAt;
    expect(chain?.url).toBe('https://cdn.test/128.mp3');
    expect(chain?.quality).toBe('128k');
    expect(chain?.upstream).toBe('lx');
    // 优先窗内拿不到 320k 就要先行，不等 320k 的整条预算
    expect(elapsed).toBeLessThan(PREFER_QUALITY_WINDOW_MS + 600);
    expect(stub.calls.sort()).toEqual(['128k', '320k']);
  });

  it('320k 在优先窗内到链时采用 320k', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(150, options.signal); return hit('https://cdn.test/320.mp3')(options); },
      '128k': hit('https://cdn.test/128.mp3'),
    });
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'race-320-in-window', lxResolve: stub.resolve });
    expect(chain?.quality).toBe('320k');
    expect(chain?.url).toBe('https://cdn.test/320.mp3');
    expect(chain?.detail).toContain('落雪 320k 命中');
  });

  it('320k 超出优先窗时 128k 先行', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(PREFER_QUALITY_WINDOW_MS + 600, options.signal); return hit('https://cdn.test/320.mp3')(options); },
      '128k': hit('https://cdn.test/128.mp3'),
    });
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'race-320-late', lxResolve: stub.resolve });
    const elapsed = Date.now() - startedAt;
    expect(chain?.url).toBe('https://cdn.test/128.mp3');
    expect(chain?.quality).toBe('128k');
    expect(elapsed).toBeLessThan(PREFER_QUALITY_WINDOW_MS + 600);
  });

  it('请求 128k 时优先窗内采用 128k', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(120, options.signal); return hit('https://cdn.test/320.mp3')(options); },
      '128k': hit('https://cdn.test/128.mp3'),
    });
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'race-128-requested', br: '128', lxResolve: stub.resolve });
    expect(chain?.quality).toBe('128k');
    expect(chain?.url).toBe('https://cdn.test/128.mp3');
  });
});

describe('同歌取链去重', () => {
  it('同一首歌同时只取一次链（两条音质线路各一次）', async () => {
    const stub = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    const options: OnlineChainOptions = { ...baseOptions, id: 'dedup-1', title: '黄昏', artist: '周传雄', lxResolve: stub.resolve };
    const [first, second] = await Promise.all([getOnlineChain(options), getOnlineChain(options)]);
    expect(first).toBe(second);
    expect(first?.url).toBeTruthy();
    // 只有一次取链：两条音质线路各跑一次，而不是两次取链（四次线路）
    expect(stub.calls.length).toBe(2);
  });

  it('取链结果缓存复用，再次请求不再取链', async () => {
    const stub = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    const options: OnlineChainOptions = { ...baseOptions, id: 'dedup-2', lxResolve: stub.resolve };
    await getOnlineChain(options);
    const afterFirst = stub.calls.length;
    await getOnlineChain(options);
    expect(stub.calls.length).toBe(afterFirst);
  });

  it('不同歌曲各自取链', async () => {
    const stub = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    await getOnlineChain({ ...baseOptions, id: 'dedup-a', lxResolve: stub.resolve });
    const afterFirst = stub.calls.length;
    await getOnlineChain({ ...baseOptions, id: 'dedup-b', lxResolve: stub.resolve });
    expect(stub.calls.length).toBeGreaterThan(afterFirst);
  });

  it('缓存键只认歌曲与取链方式，接口参数一致即共用', () => {
    const audio = { kind: 'netease', id: 'key-1', br: '320', useLx: true, title: '黄昏', artist: '周传雄' } as const;
    const attribution = { kind: 'netease', id: 'key-1', br: '320', useLx: true, title: '黄昏', artist: '周传雄' } as const;
    expect(chainKey(audio)).toBe(chainKey(attribution));
    expect(chainKey({ ...audio, id: 'key-2' })).not.toBe(chainKey(audio));
  });

  it('换了 t 标记就重新取链，同一标记仍然复用', async () => {
    const stub = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    const options = { ...baseOptions, id: 'nonce-1', lxResolve: stub.resolve };
    await getOnlineChain({ ...options, nonce: 'a0' });
    const afterFirst = stub.calls.length;
    // 重试换了标记：服务端重新取链，不会复用上一档的死链
    await getOnlineChain({ ...options, nonce: 'a1' });
    expect(stub.calls.length).toBeGreaterThan(afterFirst);
    const afterSecond = stub.calls.length;
    await getOnlineChain({ ...options, nonce: 'a1' });
    expect(stub.calls.length).toBe(afterSecond);
  });

  it('t 标记与取链预算都进缓存键', () => {
    const base = { kind: 'netease', id: 'key-2', br: '320', useLx: true } as const;
    expect(chainKey({ ...base, nonce: 'a0' })).not.toBe(chainKey({ ...base, nonce: 'a1' }));
    expect(chainKey({ ...base, budgetMs: 6000 })).not.toBe(chainKey({ ...base, budgetMs: 8000 }));
  });
});

describe('音频接口与归因接口共用同一次取链', () => {
  it('并发请求时上游只被取链一次', async () => {
    const stub = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    const options = { ...baseOptions, id: 'shared-1', title: '黄昏', artist: '周传雄', lxResolve: stub.resolve };
    const [stream, attribution] = await Promise.all([
      streamOnlineAudio({ ...options, range: 'bytes=0-11' }),
      audioAttribution({ ...options, range: null }),
    ]);
    expect(stream.ok).toBe(true);
    expect(stream.ok && stream.response.status).toBe(206);
    expect(attribution.upstream).toBe('lx');
    expect(attribution.detail).toContain('落雪');
    // 两个接口共用同一次取链：两条音质线路各一次
    expect(stub.calls.length).toBe(2);
  });
});

describe('取链预算', () => {
  it('所有线路都无链时在总预算内结束', async () => {
    const stub = lxStub({ '320k': async () => null, '128k': async () => null });
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'budget-1', fetcher: cdnOnlyFetcher, lxResolve: stub.resolve });
    const elapsed = Date.now() - startedAt;
    expect(chain).toBeNull();
    expect(elapsed).toBeLessThan(CHAIN_BUDGET_MS + 500);
  });

  it('落雪无链时降级网易 outer', async () => {
    const stub = lxStub({ '320k': async () => null, '128k': async () => null });
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'budget-2', lxResolve: stub.resolve });
    expect(chain?.upstream).toBe('outer');
    expect(chain?.url).toContain('music.163.com/song/media/outer/url');
  });

  it('线路超时也不超过单线路预算', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(10_000, options.signal); return null; },
      '128k': async (options) => { await sleep(10_000, options.signal); return null; },
    });
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({ ...baseOptions, id: 'budget-3', fetcher: blockedFetcher, lxResolve: stub.resolve });
    const elapsed = Date.now() - startedAt;
    expect(chain).toBeNull();
    expect(elapsed).toBeLessThan(CHAIN_BUDGET_MS + 500);
  }, 20000);

  it('取链预算收紧时更早结束', async () => {
    const stub = lxStub({
      '320k': async (options) => { await sleep(10_000, options.signal); return null; },
      '128k': async (options) => { await sleep(10_000, options.signal); return null; },
    });
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'budget-tight', fetcher: blockedFetcher, lxResolve: stub.resolve, budgetMs: 2200,
    });
    const elapsed = Date.now() - startedAt;
    expect(chain).toBeNull();
    expect(elapsed).toBeLessThan(3200);
  }, 15000);
});

describe('injahow 与落雪双源竞速', () => {
  it('injahow 先出真链时直接采用，落雪线路不启动', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-injahow-first', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('injahow');
    expect(chain?.url).toBe('https://cdn.test/injahow.mp3');
    expect(chain?.detail).toContain('injahow 命中');
    expect(chain?.detailEn).toContain('injahow hit');
    // injahow 先到链：落雪（pdone）线路根本没起来
    expect(lx.calls.length).toBe(0);
    expect(injahow.calls.length).toBe(1);
  });

  it('injahow 提前失败时落雪立刻起步，不等满错峰窗', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowEmpty);
    const startedAt = Date.now();
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-injahow-early-fail', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    const elapsed = Date.now() - startedAt;
    expect(chain?.upstream).toBe('lx');
    expect(chain?.url).toBe('https://cdn.test/lx-320.mp3');
    expect(chain?.detail).toContain('injahow 提前失败');
    expect(elapsed).toBeLessThan(INJAHOW_HEDGE_DELAY_MS);
  });

  it('injahow 未出真链时，落雪在 500-800ms 错峰窗后起步', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowSilent);
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-hedge-window', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('lx');
    // 错峰窗常量落在 500-800ms 区间
    expect(INJAHOW_HEDGE_DELAY_MS).toBeGreaterThanOrEqual(500);
    expect(INJAHOW_HEDGE_DELAY_MS).toBeLessThanOrEqual(800);
    // injahow 先发，落雪在错峰窗之后才起步
    expect(injahow.calls[0]).toBeLessThan(lx.times[0]);
    expect(lx.times[0]).toBeGreaterThanOrEqual(500);
    expect(lx.times[0]).toBeLessThan(1000);
  });

  it('injahow 的链字节验活失败时不算命中，落雪接棒', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://html.test/fake.mp3'));
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-fake-link', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('lx');
    expect(chain?.url).toBe('https://cdn.test/lx-320.mp3');
    expect(chain?.detail).not.toContain('injahow 命中');
  });

  it('injahow 与落雪都没有可用直链时降级网易 outer 兜底', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    const injahow = injahowStub(injahowEmpty);
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-fallback', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('outer');
    expect(chain?.url).toContain('music.163.com/song/media/outer/url');
    expect(chain?.detail).toContain('兜底');
  });

  it('injahow 关闭时网易只走落雪', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-injahow-off', useInjahow: false,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('lx');
    expect(injahow.calls.length).toBe(0);
  });

  it('默认开启 injahow（网易平台）', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'dual-default-on', useInjahow: undefined,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('injahow');
    expect(injahow.calls.length).toBe(1);
  });

  it('injahow 单次请求预算 3200ms 能容纳 2.67s 的慢样本', () => {
    expect(INJAHOW_REQUEST_MS).toBe(3200);
    expect(INJAHOW_REQUEST_MS).toBeGreaterThan(2670);
    expect(INJAHOW_BUDGET_MS).toBe(6000);
    expect(PROBE_TIMEOUT_MS).toBe(2500);
    expect(CHAIN_BUDGET_MS).toBe(8000);
  });

  it('injahow 慢样本（2.67s）仍能取到链', async () => {
    const lx = lxStub({
      '320k': async (options) => { await sleep(10_000, options.signal); return null; },
      '128k': async (options) => { await sleep(10_000, options.signal); return null; },
    });
    const injahow = injahowStub(async (options) => {
      await sleep(2670, options.signal);
      return { status: 'ok', url: 'https://cdn.test/slow.mp3', elapsedMs: 2670 };
    });
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'inj-slow-2670', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('injahow');
    expect(chain?.url).toBe('https://cdn.test/slow.mp3');
  }, 15000);
});

describe('酷我与 QQ 只走落雪', () => {
  it('酷我与 QQ 不调用 injahow，落雪按 kw / tx 平台取链', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const kw = await resolveOnlineChain({
      ...baseOptions, kind: 'kuwo', id: 'kw-1', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(kw?.upstream).toBe('lx');
    const tx = await resolveOnlineChain({
      ...baseOptions, kind: 'qq', id: 'tx-1', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(tx?.upstream).toBe('lx');
    expect(injahow.calls.length).toBe(0);
    expect(lx.platforms).toEqual(['kw', 'kw', 'tx', 'tx']);
  });
});

describe('取链归因区分来源', () => {
  it('归因分别报告 injahow、落雪与兜底', async () => {
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const fromInjahow = await audioAttribution({
      ...baseOptions, id: 'attr-injahow', useInjahow: true, injahowResolve: injahow.resolve, range: null,
    });
    expect(fromInjahow.upstream).toBe('injahow');
    expect(fromInjahow.detail).toContain('injahow 命中');

    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const fromLx = await audioAttribution({
      ...baseOptions, id: 'attr-lx', useInjahow: false, lxResolve: lx.resolve, range: null,
    });
    expect(fromLx.upstream).toBe('lx');
    expect(fromLx.detail).toContain('落雪');

    const empty = lxStub({ '320k': async () => null, '128k': async () => null });
    const fromFallback = await audioAttribution({
      ...baseOptions, id: 'attr-outer', useInjahow: false, lxResolve: empty.resolve, range: null,
    });
    expect(fromFallback.upstream).toBe('outer');
    expect(fromFallback.detail).toContain('兜底');
  });

  it('两条来源都无链时归因报告 none 并带失败分类', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    const injahow = injahowStub(injahowEmpty);
    const attribution = await audioAttribution({
      ...baseOptions, id: 'attr-none', useInjahow: true, fetcher: cdnOnlyFetcher,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve, range: null,
    });
    expect(attribution.upstream).toBe('none');
    expect(attribution.detail).toContain('没有可用直链');
    expect(attribution.failure).toBeTruthy();
  });

  it('音频与归因接口并发时 injahow 只取一次链', async () => {
    const injahow = injahowStub(injahowHit('https://cdn.test/injahow.mp3'));
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const options = {
      ...baseOptions, id: 'dual-shared', useInjahow: true,
      injahowResolve: injahow.resolve, lxResolve: lx.resolve,
    };
    const [stream, attribution] = await Promise.all([
      streamOnlineAudio({ ...options, range: 'bytes=0-11' }),
      audioAttribution({ ...options, range: null }),
    ]);
    expect(stream.ok).toBe(true);
    expect(stream.ok && stream.response.status).toBe(206);
    expect(stream.ok && stream.response.headers.get('X-Tingyu-Upstream')).toBe('injahow');
    expect(attribution.upstream).toBe('injahow');
    // 两个接口共用同一次取链：injahow 只请求了一次
    expect(injahow.calls.length).toBe(1);
  });
});

describe('injahow 重试策略', () => {
  it('200 空正文表示没有版权链，不重试', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    const injahow = injahowStub(injahowEmpty);
    await resolveOnlineChain({
      ...baseOptions, id: 'inj-empty-noretry', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(injahow.calls.length).toBe(1);
  });

  it('网络异常或超时时重试一次，最多两次尝试', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    let attempts = 0;
    const injahow = injahowStub(async () => {
      attempts += 1;
      return { status: 'timeout', elapsedMs: 10, failure: 'request_timeout' };
    });
    await resolveOnlineChain({
      ...baseOptions, id: 'inj-timeout-retry', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(INJAHOW_ATTEMPTS).toBe(2);
    expect(injahow.calls.length).toBe(2);
  });

  it('重试后拿到真链时采用真链', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    let attempts = 0;
    const injahow = injahowStub(async () => {
      attempts += 1;
      if (attempts === 1) return { status: 'error', elapsedMs: 10, failure: 'request_error' };
      return { status: 'ok', url: 'https://cdn.test/injahow-retry.mp3', elapsedMs: 10 };
    });
    const chain = await resolveOnlineChain({
      ...baseOptions, id: 'inj-retry', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(chain?.upstream).toBe('injahow');
    expect(chain?.url).toBe('https://cdn.test/injahow-retry.mp3');
    expect(injahow.calls.length).toBe(2);
  });

  it('字节验活失败不在本线路内重试，直接交给另一条来源', async () => {
    const lx = lxStub({ '320k': hit('https://cdn.test/lx-320.mp3'), '128k': hit('https://cdn.test/lx-128.mp3') });
    const injahow = injahowStub(injahowHit('https://html.test/fake.mp3'));
    await resolveOnlineChain({
      ...baseOptions, id: 'inj-probe-noretry', useInjahow: true,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(injahow.calls.length).toBe(1);
  });
});

describe('失败分类与负缓存', () => {
  it('失败结论带分类，notes 说明每条线路的原因', async () => {
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    const injahow = injahowStub(injahowEmpty);
    const outcome = await resolveOnlineChainOutcome({
      ...baseOptions, id: 'attr-reason', useInjahow: true, fetcher: cdnOnlyFetcher,
      lxResolve: lx.resolve, injahowResolve: injahow.resolve,
    });
    expect(outcome.chain).toBeNull();
    expect(outcome.failure).toBeTruthy();
    expect(outcome.notes.join('；')).toContain('落雪');
    expect(outcome.notes.join('；')).toContain('没有可用直链');
  });

  it('负缓存时长按失败分类区分：明确无链 5s、超时 1.5s、5xx 2s、取消与预算不足不缓存', () => {
    expect(negativeTtlMs('no_match')).toBe(NEGATIVE_TTL_NO_MATCH_MS);
    expect(negativeTtlMs('empty')).toBe(NEGATIVE_TTL_NO_MATCH_MS);
    expect(negativeTtlMs('no_location')).toBe(NEGATIVE_TTL_NO_MATCH_MS);
    expect(negativeTtlMs('request_timeout')).toBe(NEGATIVE_TTL_TRANSIENT_MS);
    expect(negativeTtlMs('request_error')).toBe(NEGATIVE_TTL_TRANSIENT_MS);
    expect(negativeTtlMs('http_error', 503)).toBe(NEGATIVE_TTL_SERVER_ERROR_MS);
    expect(negativeTtlMs('http_error', 403)).toBe(0);
    expect(negativeTtlMs('cancelled')).toBe(0);
    expect(negativeTtlMs('budget_exhausted')).toBe(0);
    expect(negativeTtlMs('unknown')).toBe(0);
  });

  it('明确无链的失败会进负缓存，同标记直接快速失败', async () => {
    const stub = lxStub({ '320k': async () => null, '128k': async () => null });
    const options: OnlineChainOptions = {
      ...baseOptions, id: 'negative-1', fetcher: cdnOnlyFetcher, lxResolve: stub.resolve,
    };
    const first = await getOnlineChainOutcome(options);
    expect(first.chain).toBeNull();
    expect(first.failure).toBeTruthy();
    const callsAfterFirst = stub.calls.length;
    // 负缓存命中：不再打上游
    const second = await getOnlineChainOutcome(options);
    expect(second.chain).toBeNull();
    expect(second.notes.join('')).toContain('失败冷却');
    expect(stub.calls.length).toBe(callsAfterFirst);
  });

  it('新标记可以绕过负缓存一次，之后同歌进入冷却', async () => {
    let unavailable = true;
    const options: OnlineChainOptions = {
      ...baseOptions, id: 'negative-2', fetcher: cdnOnlyFetcher,
      lxResolve: async (lxOptions) => (unavailable ? null : hit('https://cdn.test/320.mp3')(lxOptions)),
    };
    expect((await getOnlineChainOutcome(options)).chain).toBeNull();
    unavailable = false;
    // 新标记绕过负缓存：真的重新取链
    const retry = await getOnlineChainOutcome({ ...options, nonce: 'a1' });
    expect(retry.chain?.url).toBe('https://cdn.test/320.mp3');
    // 成功之后负缓存被清掉
    expect((await getOnlineChainOutcome({ ...options, nonce: 'a1' })).chain?.url).toBe('https://cdn.test/320.mp3');
    expect(FAILURE_COOLDOWN_MS).toBe(2000);
  });

  it('负缓存按（平台, 编号, 音质, 取链方式）维度，不含重试标记', () => {
    const base = { kind: 'netease', id: 'neg-key', br: '320', useLx: true } as const;
    expect(failureKey({ ...base, nonce: 'a0' })).toBe(failureKey({ ...base, nonce: 'a1' }));
    expect(failureKey({ ...base, br: '128' })).not.toBe(failureKey(base));
    expect(failureKey({ ...base, useLx: false })).not.toBe(failureKey(base));
    expect(failureKey({ ...base, id: 'other' })).not.toBe(failureKey(base));
  });
});

describe('取链结构化日志', () => {
  it('命中时记录来源与总耗时，不记录直链', async () => {
    const lines: string[] = [];
    const lx = lxStub({ '320k': hit('https://cdn.test/320.mp3'), '128k': hit('https://cdn.test/128.mp3') });
    await resolveOnlineChain({ ...baseOptions, id: 'log-hit', lxResolve: lx.resolve, log: (message, ...rest) => lines.push(message + ' ' + rest.join(' ')) });
    const hitLine = lines.find(line => line.includes('[chain] hit'));
    expect(hitLine).toBeTruthy();
    expect(hitLine).toContain('"upstream":"lx"');
    expect(hitLine).not.toContain('https://cdn.test');
  });

  it('失败时记录分类与各腿耗时，不记录直链', async () => {
    const lines: string[] = [];
    const lx = lxStub({ '320k': async () => null, '128k': async () => null });
    await resolveOnlineChain({
      ...baseOptions, id: 'log-miss', fetcher: cdnOnlyFetcher, lxResolve: lx.resolve,
      log: (message, ...rest) => lines.push(message + ' ' + rest.join(' ')),
    });
    const missLine = lines.find(line => line.includes('[chain] miss'));
    expect(missLine).toBeTruthy();
    expect(missLine).toContain('"failure"');
    expect(missLine).toContain('"legs"');
    expect(missLine).not.toContain('https://');
  });
});
