/**
 * injahow Meting 取链源：https://api.injahow.cn/meting/?type=url&server=netease&id=<songid>
 *
 * 实测行为（2026-12）：
 *   - 有可用链接：302 + Location 指向网易 CDN 直链（m*.music.126.net/.../*.mp3），CDN 支持 Range（206）。
 *   - 无可用链接（版权限制等）：200 + 空 HTML 响应，没有 Location。
 * 本模块只负责把 CDN 直链取出来；这条链是不是"真链"由上层字节验活判定（Range 206 + 音频魔数），
 * 假链不算成功，取链会继续等另一个来源。
 */
import { boundFetch, BROWSER_UA } from './upstream';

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

/** 取链请求地址 */
export const injahowUrl = (id: string) => {
  const url = new URL(INJAHOW_ENDPOINT);
  url.search = new URLSearchParams({ type: 'url', server: INJAHOW_SERVER, id }).toString();
  return url.toString();
};

/**
 * 取链：请求 meting 接口，跟随不到重定向时读 Location 里的 CDN 直链。
 * 没有可用链接（200 空响应）返回 null；网络异常同样返回 null，由上层换另一个来源。
 */
export async function resolveInjahowUrl(options: InjahowOptions): Promise<InjahowResult | null> {
  const startedAt = Date.now();
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2000);
  const request = injahowUrl(options.id);
  try {
    // 手动重定向：拿到 Location 里的 CDN 直链即可，不必把音频整段拉下来
    const response = await fetcher(request, {
      headers: { 'user-agent': BROWSER_UA },
      redirect: 'manual',
      signal: controller.signal,
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      return { url: new URL(location, request).toString(), elapsedMs: Date.now() - startedAt };
    }
    // 没有 Location：正文里偶尔直接写链接，取到再用（是否真链交给上层验活）
    const text = await response.text().catch(() => '');
    const found = text.match(/https?:\/\/[^\s"'<>]+/);
    return found ? { url: found[0], elapsedMs: Date.now() - startedAt } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
