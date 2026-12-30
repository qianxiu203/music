/**
 * injahow Meting 取链源：https://api.injahow.cn/meting/?type=url&server=netease&id=<songid>
 *
 * 实测行为（2026-12）：
 *   - 有可用链接：302 + Location 指向网易 CDN 直链（m*.music.126.net/.../*.mp3），CDN 支持 Range（206）。
 *   - 无可用链接（版权限制等）：200 + 空 HTML 响应，没有 Location。
 * 本模块只负责把 CDN 直链取出来；这条链是不是"真链"由上层字节验活判定（Range 206 + 音频魔数），
 * 假链不算成功，取链会继续等另一个来源。
 *
 * 取链结果带失败分类（空正文 / 无 Location / 超时 / 网络异常 / HTTP 错误）：
 * 上层据此决定要不要重试——空正文代表没有版权链，不重试；网络异常与超时才值得再试一次。
 */
import { boundFetch, BROWSER_UA } from './upstream';
import type { FailureKind } from '../src/types';

/** injahow Meting 接口地址 */
export const INJAHOW_ENDPOINT = 'https://api.injahow.cn/meting/';

/** injahow 只接网易平台：kw / tx 仍走落雪 */
export const INJAHOW_SERVER = 'netease';

export interface InjahowOptions {
  /** 网易歌曲编号 */
  id: string;
  /** 取链预算（毫秒）：到点即中止 */
  timeoutMs?: number;
  /** 出站请求实现（测试可注入） */
  fetcher?: typeof fetch;
  /** 外部取消信号（竞速落败时中止在途请求） */
  signal?: AbortSignal;
  /** 日志通道 */
  log?: (message: string, ...rest: unknown[]) => void;
}

export interface InjahowResult {
  /** 网易 CDN 直链 */
  url: string;
  /** 取链耗时（毫秒） */
  elapsedMs: number;
}

/** 取链结果：区分"拿到链"与"为什么没拿到" */
export type InjahowOutcome =
  | { status: 'ok'; url: string; elapsedMs: number }
  | { status: 'empty'; elapsedMs: number; failure: 'empty' }
  | { status: 'no_location'; elapsedMs: number; failure: 'no_location' }
  | { status: 'timeout'; elapsedMs: number; failure: 'request_timeout' }
  | { status: 'cancelled'; elapsedMs: number; failure: 'cancelled' }
  | { status: 'error'; elapsedMs: number; failure: 'request_error' | 'http_error'; httpStatus?: number };

/** 取链请求地址 */
export const injahowUrl = (id: string) => {
  const url = new URL(INJAHOW_ENDPOINT);
  url.search = new URLSearchParams({ type: 'url', server: INJAHOW_SERVER, id }).toString();
  return url.toString();
};

/**
 * 取链：请求 meting 接口，跟随不到重定向时读 Location 里的 CDN 直链。
 * 返回结构化结果：没有可用链接（200 空响应）算"无链"；网络异常、超时、HTTP 错误各自带分类，
 * 由上层决定换来源还是再试一次。
 */
export async function resolveInjahowUrl(options: InjahowOptions): Promise<InjahowOutcome> {
  const startedAt = Date.now();
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 3200);
  const request = injahowUrl(options.id);
  try {
    // 手动重定向：拿到 Location 里的 CDN 直链即可，不必把音频整段拉下来
    const response = await fetcher(request, {
      headers: { 'user-agent': BROWSER_UA },
      redirect: 'manual',
      signal: controller.signal,
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400) {
      if (location) return { status: 'ok', url: new URL(location, request).toString(), elapsedMs: Date.now() - startedAt };
      return { status: 'no_location', elapsedMs: Date.now() - startedAt, failure: 'no_location' };
    }
    if (!response.ok) {
      return { status: 'error', elapsedMs: Date.now() - startedAt, failure: 'http_error', httpStatus: response.status };
    }
    // 没有 Location：正文里偶尔直接写链接，取到再用（是否真链交给上层验活）
    const text = await response.text().catch(() => '');
    const found = text.match(/https?:\/\/[^\s"'<>]+/);
    if (found) return { status: 'ok', url: found[0], elapsedMs: Date.now() - startedAt };
    // 200 且正文里没有链接：版权限制，没有可用直链（不重试）
    return { status: 'empty', elapsedMs: Date.now() - startedAt, failure: 'empty' };
  } catch {
    if (timedOut) return { status: 'timeout', elapsedMs: Date.now() - startedAt, failure: 'request_timeout' };
    if (options.signal?.aborted) return { status: 'cancelled', elapsedMs: Date.now() - startedAt, failure: 'cancelled' };
    return { status: 'error', elapsedMs: Date.now() - startedAt, failure: 'request_error' };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** 取链结果里的失败分类（成功时返回 null） */
export const injahowFailure = (outcome: InjahowOutcome): FailureKind | null =>
  outcome.status === 'ok' ? null : outcome.failure;
