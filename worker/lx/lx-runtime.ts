/**
 * 落雪（LX Music）取链运行时：把本项目的播放参数翻译成落雪源协议并驱动它取链。
 *
 * 源脚本本体是固定版本静态包（lx-source-pdone-allinone-v1.0.0.js，pdone/lx-music-source
 * allinone v1.0.0 的 Worker 派生件），workerd 不允许 new Function/eval，脚本在构建期
 * 打包为 ESM、由 installPdoneSource 工厂在请求级安装；宿主能力由 lx-shim.ts 提供
 * （lx.request / utils.crypto.md5 / utils.crypto.aesEncrypt / utils.buffer）。
 *
 * 平台与音质映射（听屿播放接口约定）：
 *   netease → wy、kuwo → kw、qq → tx
 *   br=128 → 128k、br=320 → 320k
 *
 * 取链只在播放时发生（调用方在点播放请求音频时才调用本模块），搜索阶段不取链。
 */
import { installPdoneSource } from './lx-source-pdone-allinone-v1.0.0.js';
import { createLxShim } from './lx-shim';

/** 平台映射：本项目来源名 → 落雪平台代号 */
export const LX_PLATFORM_MAP: Record<string, string> = {
  netease: 'wy',
  kuwo: 'kw',
  qq: 'tx',
};

/** 音质映射：本项目 br → 落雪音质代号 */
export const LX_QUALITY_MAP: Record<string, '128k' | '320k'> = {
  128: '128k',
  320: '320k',
};

/** 落雪平台代号（仅这三类接得通；不接 GD 音乐台） */
export type LxPlatform = 'wy' | 'kw' | 'tx';

/** 来源名 → 落雪平台代号；未知来源返回 null（调用方走降级） */
export function lxPlatform(source: string): LxPlatform | null {
  const code = LX_PLATFORM_MAP[String(source || '').trim().toLowerCase()];
  return (code as LxPlatform) ?? null;
}

/** br → 落雪音质代号；未指定时按 320k 请求 */
export function lxQuality(br: string | number | undefined): '128k' | '320k' {
  const key = String(br ?? '').trim();
  return LX_QUALITY_MAP[key] ?? '320k';
}

/** 备选音质：请求音质取链失败后降一档再试一次（320k 拿不到时用 128k） */
export function lxFallbackQuality(quality: '128k' | '320k'): '128k' | '320k' {
  return quality === '320k' ? '128k' : '320k';
}

/**
 * 落雪 musicInfo：不同后端读取的 ID 字段名不同，统一把同一个 ID 填进全部别名，
 * 让源脚本按 firstText 顺序取到值（与 music-Solara 的映射规则一致）。
 */
export function buildMusicInfo(platform: LxPlatform, id: string, title = '', artist = ''): Record<string, unknown> {
  const primary = String(id || '').trim();
  return {
    id: primary,
    songmid: primary,
    songId: primary,
    rid: primary,
    musicId: primary,
    hash: primary,
    copyrightId: primary,
    name: title,
    singer: artist,
    platform,
  };
}

export interface LxResolveOptions {
  /** 落雪平台代号 */
  platform: LxPlatform;
  /** 平台歌曲 ID */
  id: string;
  /** 音质 */
  quality: '128k' | '320k';
  /** 歌名（源脚本用于日志与部分后端的模糊匹配） */
  title?: string;
  /** 歌手 */
  artist?: string;
  /** 整次取链预算（毫秒） */
  timeoutMs?: number;
  /** 单个后端请求上限（毫秒） */
  backendTimeoutMs?: number;
  /** 落雪调度器预算覆盖（总预算、单线路超时、错峰延迟、内部自检超时） */
  schedulerConfig?: Record<string, number>;
  /** 外部取消信号：320k/128k 竞速时，落败的线路据此取消在途请求 */
  signal?: AbortSignal;
  /** 日志通道 */
  log?: (message: string, ...rest: unknown[]) => void;
  /** 出站请求实现（测试可注入） */
  fetchImpl?: typeof fetch;
}

export interface LxResolveResult {
  /** 取到的直链 */
  url: string;
  /** 落雪平台代号 */
  platform: LxPlatform;
  /** 请求音质 */
  quality: '128k' | '320k';
  /** 取链耗时（毫秒） */
  elapsedMs: number;
  /** 源脚本声明的平台清单 */
  declaredSources: Record<string, { name?: string }>;
}

/** 整次取链预算上限：源脚本内部还有 provider 级预算，这里只做外层兜底 */
const TOTAL_TIMEOUT_MS = 3600;
/** 单个后端请求上限 */
const BACKEND_TIMEOUT_MS = 2200;

/**
 * 通过落雪源取链。失败返回 null（调用方按 outer 兜底）。
 * 每次调用都新建请求级垫片与源实例：模块缓存、调度器、健康冷却、URL 缓存都不跨请求。
 */
export async function resolveLxUrl(options: LxResolveOptions): Promise<LxResolveResult | null> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? TOTAL_TIMEOUT_MS, TOTAL_TIMEOUT_MS));
  const deadlineAt = startedAt + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // 外部取消（竞速落败）同样要中止在途请求，避免上游连接空转
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const shim = createLxShim(options.fetchImpl ?? fetch.bind(globalThis), {
      maxRequestTimeoutMs: options.backendTimeoutMs ?? BACKEND_TIMEOUT_MS,
      log: options.log,
      signal: controller.signal,
      deadlineAt,
    });
    const installed = installPdoneSource(shim.api, { deadlineAt, schedulerConfig: options.schedulerConfig });
    const musicInfo = buildMusicInfo(options.platform, options.id, options.title, options.artist);
    const raw = await installed.handler({
      action: 'musicUrl',
      source: options.platform,
      info: { musicInfo, type: options.quality },
    });
    const url = typeof raw === 'string' ? raw : raw && typeof raw.url === 'string' ? raw.url : '';
    if (!url) return null;
    return {
      url,
      platform: options.platform,
      quality: options.quality,
      elapsedMs: Date.now() - startedAt,
      declaredSources: installed.declaredSources,
    };
  } catch (error) {
    console.error('[LX] 取链失败', error instanceof Error ? error.message : String(error));
    return null;
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}
