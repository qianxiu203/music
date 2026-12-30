/**
 * 在线取链：320k / 128k 并行竞速 + 同歌去重 + 统一预算。
 *
 * 取链链路（一次 resolveOnlineChain）：
 *   1) 落雪两条线路同时开跑（请求音质 + 备选音质），谁先拿到"字节验活通过"的链就用谁；
 *      请求音质在 800ms 优先窗内到链时优先采用（320k 优先窗）。
 *   2) 两条落雪线路都无链时，按剩余预算降级网易 outer / 酷我直链。
 *   3) 整条链路受 CHAIN_BUDGET_MS 约束，超时即返回失败，不再拖长首播等待。
 *
 * 去重：音频接口（/api/audio）与归因接口（/api/audio/attribution）对同一首歌
 * 共用同一个 in-flight Promise（chainCache），同一时刻只发一次上游取链请求。
 */

import { matchSearch, searchNetease } from './catalog';
import { lxPlatform, lxQuality, resolveLxUrl, type LxResolveOptions, type LxResolveResult } from './lx/lx-runtime';
import { boundFetch, probeAudio, refererFor, upstreamUrl } from './upstream';
import type { Track } from '../src/types';

/** 整条取链的总预算（毫秒）：首播取链 p95 目标 < 4s，取链本身不超过 3.8s */
export const CHAIN_BUDGET_MS = 3800;
/** 单条音质线路（320k / 128k）的落雪预算：两条线路并行，各自带这条上限 */
export const LX_LEG_BUDGET_MS = 3400;
/** 单个上游后端请求上限（落雪垫片按此钳制脚本自带的 timeout） */
export const BACKEND_TIMEOUT_MS = 2200;
/** 音质优先窗（毫秒）：窗口内请求音质到链就用请求音质，否则备选音质先行 */
export const PREFER_QUALITY_WINDOW_MS = 800;
/** 字节验活超时（毫秒） */
export const PROBE_TIMEOUT_MS = 1200;
/** 兜底链路（网易 outer / 酷我直链）开始前所需的最小剩余预算 */
export const FALLBACK_MIN_REMAIN_MS = 700;
/** 兜底时按歌名+歌手找网易编号的搜索预算 */
export const FALLBACK_SEARCH_MS = 900;
/** 取链结果缓存时长（毫秒）：同一首歌短时间内复用 */
export const CHAIN_TTL_MS = 60_000;

/**
 * 落雪调度器预算覆盖：总预算、单线路超时、错峰延迟、内部自检超时。
 * providerTimeoutMs 要够"星海"这类两段请求的线路用完（取令牌 + 取链各约 1s）。
 */
const LX_SCHEDULER_CONFIG = {
  totalTimeoutMs: LX_LEG_BUDGET_MS,
  providerTimeoutMs: 3200,
  hedgeDelayMs: 300,
  validateHeadTimeoutMs: 700,
  validateRangeTimeoutMs: 1500,
};

/** 单条落雪线路至少要有的预算，否则直接判失败 */
const MIN_LEG_BUDGET_MS = 400;

export type UpstreamKind = 'lx' | 'outer' | 'kuwo' | 'netease';

/** 取链结果：上游直链 + 来源归因 + 过程说明（detail 为中文说明，detailEn 为 ASCII 版，用于 HTTP 头） */
export type OnlineChain = {
  url: string;
  upstream: UpstreamKind;
  detail: string;
  detailEn: string;
  /** 命中的落雪音质（落雪线路才有） */
  quality?: string;
};

export interface OnlineChainOptions {
  /** 平台来源 */
  kind: 'kuwo' | 'netease' | 'qq';
  /** 平台歌曲编号 */
  id: string;
  /** 请求音质：320 → 320k 优先，128 → 128k 优先 */
  br: string;
  /** 歌名（兜底找网易编号时用） */
  title?: string;
  /** 歌手（兜底找网易编号时用） */
  artist?: string;
  /** 是否启用落雪取链 */
  useLx: boolean;
  /** 出站请求实现（测试可注入） */
  fetcher?: typeof fetch;
  /** 日志通道 */
  log?: (message: string, ...rest: unknown[]) => void;
  /** 落雪取链实现（测试可注入，默认走真实落雪源） */
  lxResolve?: (options: LxResolveOptions) => Promise<LxResolveResult | null>;
}

type LegQuality = '320k' | '128k';

/** 取链草稿：过程说明由 finalize 统一拼装 */
type ChainDraft = { url: string; upstream: UpstreamKind; note: string; noteEn: string; quality?: string };

/** 单条落雪线路的结果 */
type LegOutcome = { quality: LegQuality; draft: ChainDraft | null; elapsedMs: number; reason: string };

/**
 * 取链缓存：同一首歌同一时刻只取一次链。
 * 缓存项存的是"取链 Promise"，并发请求（音频接口 + 归因接口）共享同一次上游取链；
 * 取链失败不留在缓存里，下一次请求会重新取链。
 */
interface ChainEntry { chain: Promise<OnlineChain | null>; expiresAt: number }
const chainCache = new Map<string, ChainEntry>();

/** 取链缓存键：同一首歌 + 同一取链方式 + 同一音质偏好 */
export const chainKey = (options: OnlineChainOptions) => [
  options.kind, options.id, options.title ?? '', options.artist ?? '',
  options.useLx ? 'lx' : 'direct', lxQuality(options.br),
].join('|');

/** 取链（共享 in-flight）：命中缓存/在途请求时直接复用同一个 Promise */
export function getOnlineChain(options: OnlineChainOptions): Promise<OnlineChain | null> {
  const key = chainKey(options);
  const hit = chainCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.chain;
  const chain = resolveOnlineChain(options).catch(() => null);
  chainCache.set(key, { chain, expiresAt: Date.now() + CHAIN_TTL_MS });
  // 取链失败不缓存（下次重新取链），但不影响本次并发请求共享同一个 Promise
  void chain.then(result => {
    if (result) return;
    const current = chainCache.get(key);
    if (current && current.chain === chain) chainCache.delete(key);
  });
  return chain;
}

/** 直链失效时作废缓存，下次取链重新解析 */
export function invalidateOnlineChain(options: OnlineChainOptions) {
  chainCache.delete(chainKey(options));
}

/** 清空取链缓存（测试用） */
export function resetOnlineChainCache() {
  chainCache.clear();
}

/** 定时器包装：超时返回 null，Promise 先到则清掉定时器 */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

/**
 * 单条落雪线路：取链 + 字节验活。
 * 验活不通过视为这条线路无链（调用方会转用另一条线路或降级兜底）。
 */
async function runLxLeg(
  quality: LegQuality,
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<LegOutcome> {
  const platform = lxPlatform(options.kind);
  if (!platform) return { quality, draft: null, elapsedMs: 0, reason: '平台 ' + options.kind + ' 暂不支持落雪取链' };
  const budget = Math.min(LX_LEG_BUDGET_MS, deadlineAt - Date.now());
  if (budget < MIN_LEG_BUDGET_MS) return { quality, draft: null, elapsedMs: 0, reason: '预算不足' };
  const startedAt = Date.now();
  // 线路自带取消控制器：外部取消（竞速落败）与线路超时都能中止在途的上游请求
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onExternalAbort, { once: true });
  const lxOptions: LxResolveOptions = {
    platform,
    id: options.id,
    quality,
    title: options.title,
    artist: options.artist,
    timeoutMs: budget,
    backendTimeoutMs: BACKEND_TIMEOUT_MS,
    log: options.log,
    fetchImpl: fetcher,
    signal: controller.signal,
    schedulerConfig: LX_SCHEDULER_CONFIG,
  };
  let result: LxResolveResult | null = null;
  try {
    const pending = options.lxResolve ? options.lxResolve(lxOptions) : resolveLxUrl(lxOptions);
    // 线路预算由本层兜底：即使取链实现不自己超时，也不会超出单线路预算
    result = await within(pending, budget);
    if (!result) {
      controller.abort();
      return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '取链超时' };
    }
  } catch {
    controller.abort();
    return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '取链异常' };
  } finally {
    signal.removeEventListener('abort', onExternalAbort);
  }
  if (!result?.url) return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '无链' };
  const probeBudget = Math.min(PROBE_TIMEOUT_MS, deadlineAt - Date.now());
  if (probeBudget <= 0 || !await probeAudio(result.url, { fetcher, referer: refererFor(result.url), timeoutMs: probeBudget })) {
    return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '字节验活失败' };
  }
  const elapsedMs = Date.now() - startedAt;
  return {
    quality,
    elapsedMs,
    reason: '',
    draft: {
      url: result.url,
      upstream: 'lx',
      quality,
      note: '落雪 ' + quality + ' 命中（取链 ' + elapsedMs + 'ms）',
      noteEn: 'lx ' + quality + ' hit, chain ' + elapsedMs + 'ms',
    },
  };
}

/**
 * 两条音质线路并行竞速。
 * - 请求音质先到：直接采用。
 * - 备选音质先到：在优先窗（PREFER_QUALITY_WINDOW_MS）内等请求音质，超窗则先用备选音质。
 * - 两条都无链：返回 null，由调用方走网易/酷我兜底。
 */
async function raceQualities(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
): Promise<{ draft: ChainDraft | null; notes: string[] }> {
  const preferred = lxQuality(options.br) as LegQuality;
  const other: LegQuality = preferred === '320k' ? '128k' : '320k';
  const startedAt = Date.now();
  const controllers = new Map<LegQuality, AbortController>();
  const legs = [preferred, other].map(quality => {
    const controller = new AbortController();
    controllers.set(quality, controller);
    const promise = runLxLeg(quality, options, deadlineAt, fetcher, controller.signal)
      .catch(() => ({ quality, draft: null, elapsedMs: 0, reason: '取链异常' } as LegOutcome));
    return { quality, promise };
  });

  const pending = new Map<LegQuality, Promise<LegOutcome>>(legs.map(leg => [leg.quality, leg.promise]));
  const outcomes: LegOutcome[] = [];
  let winner: LegOutcome | null = null;
  while (pending.size) {
    const settled = await Promise.race([...pending.values()]);
    pending.delete(settled.quality);
    outcomes.push(settled);
    if (settled.draft) { winner = settled; break; }
  }

  const notes: string[] = [];
  for (const outcome of outcomes) {
    if (!outcome.draft) notes.push('落雪 ' + outcome.quality + ' ' + outcome.reason);
  }

  if (!winner) {
    // 两条线路都没出链：把还在跑的一条记为超时
    for (const leg of legs) {
      if (!outcomes.some(outcome => outcome.quality === leg.quality)) {
        controllers.get(leg.quality)?.abort();
        notes.push('落雪 ' + leg.quality + ' 超时');
      }
    }
    return { draft: null, notes };
  }

  if (winner.quality === preferred) {
    // 请求音质先到：取消另一条线路，避免继续打上游
    controllers.get(other)?.abort();
    return { draft: winner.draft, notes };
  }

  // 备选音质先到：优先窗内等请求音质
  const preferPromise = pending.get(preferred);
  const remain = startedAt + PREFER_QUALITY_WINDOW_MS - Date.now();
  if (preferPromise && remain > 0) {
    const preferredOutcome = await within(preferPromise, remain);
    if (preferredOutcome?.draft) {
      controllers.get(other)?.abort();
      return { draft: preferredOutcome.draft, notes };
    }
    notes.push('落雪 ' + preferred + (preferredOutcome ? ' ' + preferredOutcome.reason : ' 未在优先窗内返回'));
  }
  controllers.get(preferred)?.abort();
  return { draft: winner.draft, notes };
}

/** 兜底链路：网易 outer（外链分享地址）/ 酷我直链，只在还剩预算时尝试 */
async function fallbackChain(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
): Promise<{ draft: ChainDraft | null; notes: string[] }> {
  const notes: string[] = [];
  const remain = () => deadlineAt - Date.now();
  if (remain() < FALLBACK_MIN_REMAIN_MS) return { draft: null, notes };

  let neteaseId = options.kind === 'netease' ? options.id : '';
  if (!neteaseId && (options.title || options.artist)) {
    const searchBudget = Math.min(FALLBACK_SEARCH_MS, remain() - PROBE_TIMEOUT_MS);
    if (searchBudget >= 400) {
      const found = await searchNetease((options.title + ' ' + (options.artist ?? '')).trim(), fetcher, searchBudget).catch(() => [] as Track[]);
      const hit = matchSearch({ id: '', title: options.title ?? '', artist: options.artist ?? '', source: 'netease' }, found);
      if (hit) neteaseId = hit.id;
    }
  }
  if (neteaseId) {
    const url = upstreamUrl('netease', neteaseId);
    const probeBudget = Math.min(PROBE_TIMEOUT_MS, remain());
    if (probeBudget > 0 && await probeAudio(url, { fetcher, referer: 'https://music.163.com/', timeoutMs: probeBudget })) {
      notes.push('网易 outer 兜底 id=' + neteaseId);
      return {
        draft: { url, upstream: 'outer', note: '网易 outer 兜底 id=' + neteaseId, noteEn: 'fallback netease outer id=' + neteaseId },
        notes,
      };
    }
    notes.push('网易 outer 字节验活失败');
  }
  if (options.kind === 'kuwo') {
    const url = upstreamUrl('kuwo', options.id);
    const probeBudget = Math.min(PROBE_TIMEOUT_MS, remain());
    if (probeBudget > 0 && await probeAudio(url, { fetcher, referer: 'https://www.kuwo.cn/', timeoutMs: probeBudget })) {
      notes.push('酷我直链兜底');
      return { draft: { url, upstream: 'kuwo', note: '酷我直链兜底', noteEn: 'fallback kuwo direct' }, notes };
    }
    notes.push('酷我直链字节验活失败');
  }
  return { draft: null, notes };
}

/** 拼装过程说明：中文给前端看，ASCII 版放进 HTTP 头 */
function finalize(draft: ChainDraft, notes: string[], startedAt: number): OnlineChain {
  const totalMs = Date.now() - startedAt;
  const detail = notes.concat(draft.note).join('；') + '；总耗时 ' + totalMs + 'ms';
  const parts = notes.map((note, index) => (index + 1) + ': ' + note.replace(/[^\x20-\x7e]+/g, '')).filter(Boolean);
  parts.push(draft.noteEn, 'total ' + totalMs + 'ms');
  return {
    url: draft.url,
    upstream: draft.upstream,
    detail,
    detailEn: parts.join('; '),
    quality: draft.quality,
  };
}

/**
 * 取链主流程：落雪双音质竞速 → 网易/酷我兜底，全程受总预算约束。
 * 返回 null 表示这首歌暂时没有可用直链。
 */
export async function resolveOnlineChain(options: OnlineChainOptions): Promise<OnlineChain | null> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + CHAIN_BUDGET_MS;
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const notes: string[] = [];

  if (options.useLx) {
    if (lxPlatform(options.kind)) {
      const race = await raceQualities(options, deadlineAt, fetcher);
      notes.push(...race.notes);
      if (race.draft) return finalize(race.draft, notes, startedAt);
    } else {
      notes.push('平台 ' + options.kind + ' 暂不支持落雪取链');
    }
  }

  const fallback = await fallbackChain(options, deadlineAt, fetcher);
  notes.push(...fallback.notes);
  if (fallback.draft) return finalize(fallback.draft, notes, startedAt);
  return null;
}
