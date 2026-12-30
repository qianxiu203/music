/**
 * 在线取链：双源竞速（injahow 优先 + 落雪错峰） + 同歌去重 + 统一预算。
 *
 * 取链链路（一次 resolveOnlineChain）：
 *   1) 网易平台走双源竞速：injahow meting 先发，优先窗（INJAHOW_HEDGE_DELAY_MS）内没出
 *      真链就起落雪（pdone）双音质线路；两条来源并行，谁先拿到"字节验活通过"的链就用谁。
 *      injahow 提前失败（无可用链接 / 超时）时立刻起落雪，不让 injahow 拖住 pdone。
 *   2) 酷我 / QQ 平台只走落雪双音质线路（injahow 只接网易）。
 *   3) 落雪与 injahow 都无链时，按剩余预算降级网易 outer / 酷我直链。
 *   4) 整条链路受 CHAIN_BUDGET_MS 约束，超时即返回失败，不再拖长首播等待。
 *
 * 去重：音频接口（/api/audio）与归因接口（/api/audio/attribution）对同一首歌
 * 共用同一个 in-flight Promise（chainCache），同一时刻只发一次上游取链请求。
 *
 * 失败分类：每条线路的失败都带原因（空正文 / 无 Location / 超时 / 验活失败 / 无匹配…），
 * 汇总成一句话给前端，并决定要不要进失败冷却（见 negativeCache）。
 */

import { matchSearch, searchNetease } from './catalog';
import { resolveInjahowUrl, type InjahowOutcome } from './injahow';
import { lxPlatform, lxQuality, resolveLxUrl, type LxResolveOptions, type LxResolveResult } from './lx/lx-runtime';
import { boundFetch, probeAudio, refererFor, upstreamUrl } from './upstream';
import type { FailureKind, Track } from '../src/types';

/**
 * 整条取链的总预算（毫秒）：含 injahow 错峰等待与字节验活
 * （实测：injahow meting 0.5~3.2s、CDN 验活 0.5~1.8s、落雪要串 3~4 个后端 3.2~3.5s；
 *  原 4400ms 预算会把两条来源一起掐死 → 取链返回 null → /api/audio 502 → 页面播放失败）
 */
export const CHAIN_BUDGET_MS = 8000;
/** 单条音质线路（320k / 128k）的落雪预算：两条线路并行，各自带这条上限 */
export const LX_LEG_BUDGET_MS = 5000;
/** 单个上游后端请求上限（落雪垫片按此钳制脚本自带的 timeout） */
export const BACKEND_TIMEOUT_MS = 3000;
/** 音质优先窗（毫秒）：窗口内请求音质到链就用请求音质，否则备选音质先行 */
export const PREFER_QUALITY_WINDOW_MS = 800;
/** injahow 错峰窗（毫秒）：这段时间 injahow 独占先发，没出真链才起落雪 */
export const INJAHOW_HEDGE_DELAY_MS = 600;
/** injahow 整条线路预算（毫秒）：含取链与字节验活 */
export const INJAHOW_BUDGET_MS = 6000;
/** injahow 单次 meting 请求上限（毫秒）：实测慢样本 2.67s，留约 0.5s 余量 */
export const INJAHOW_REQUEST_MS = 3200;
/** injahow 取链尝试次数：只有网络异常 / HTTP 错误 / 超时才值得再试一次 */
export const INJAHOW_ATTEMPTS = 2;
/** 字节验活超时（毫秒）：实测 CDN 验活 0.5~1.8s，原 1200ms 会把好链判死 */
export const PROBE_TIMEOUT_MS = 2500;
/** 线路预算里预留给字节验活的时间（毫秒）：保证验活有机会跑 */
export const MIN_PROBE_RESERVE_MS = 800;
/** 兜底链路（网易 outer / 酷我直链）开始前所需的最小剩余预算 */
export const FALLBACK_MIN_REMAIN_MS = 1200;
/** 兜底时按歌名+歌手找网易编号的搜索预算 */
export const FALLBACK_SEARCH_MS = 700;
/** 取链结果缓存时长（毫秒）：同一首歌短时间内复用 */
export const CHAIN_TTL_MS = 45_000;
/** 取链缓存最大条目数：避免 isolate 长期增长 */
export const MAX_CHAIN_CACHE_ENTRIES = 500;
/** 失败冷却：明确没有版权链的结论缓存 5s */
export const NEGATIVE_TTL_NO_MATCH_MS = 5_000;
/** 失败冷却：超时与网络错误缓存 1.5s */
export const NEGATIVE_TTL_TRANSIENT_MS = 1_500;
/** 失败冷却：上游 5xx 缓存 2s */
export const NEGATIVE_TTL_SERVER_ERROR_MS = 2_000;
/** 失败冷却：新 nonce 绕过负缓存后，同一首歌进入的冷却时长 */
export const FAILURE_COOLDOWN_MS = 2_000;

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

export type UpstreamKind = 'injahow' | 'lx' | 'outer' | 'kuwo' | 'netease';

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
  /** 是否启用 injahow 取链（只对网易平台生效） */
  useInjahow?: boolean;
  /** 重试标记：前端重试时换标记，服务端按新标记重新取链而不是复用旧链 */
  nonce?: string;
  /** 本次取链的总预算上限（毫秒）：重试用更短的预算，避免长时间死等 */
  budgetMs?: number;
  /** 出站请求实现（测试可注入） */
  fetcher?: typeof fetch;
  /** 日志通道 */
  log?: (message: string, ...rest: unknown[]) => void;
  /** 落雪取链实现（测试可注入，默认走真实落雪源） */
  lxResolve?: (options: LxResolveOptions) => Promise<LxResolveResult | null>;
  /** injahow 取链实现（测试可注入，默认走真实落雪源） */
  injahowResolve?: (options: { id: string; timeoutMs: number; fetcher: typeof fetch; signal: AbortSignal }) => Promise<InjahowOutcome>;
}

type LegQuality = '320k' | '128k';

/** 取链草稿：过程说明由 finalize 统一拼装 */
type ChainDraft = { url: string; upstream: UpstreamKind; note: string; noteEn: string; quality?: string };

/** 单条取链来源的结果（落雪线路 / injahow 线路通用） */
type SourceOutcome = { draft: ChainDraft | null; elapsedMs: number; reason: string; failure?: FailureKind; httpStatus?: number };

/** 单条落雪线路的结果 */
type LegOutcome = SourceOutcome & { quality: LegQuality };

/**
 * 取链缓存：同一首歌同一时刻只取一次链。
 * 缓存项存的是"取链 Promise"，并发请求（音频接口 + 归因接口）共享同一次上游取链；
 * 取链失败不留在缓存里，下一次请求会重新取链（失败结论另存进失败冷却）。
 */
interface ChainEntry { outcome: Promise<ChainOutcome>; expiresAt: number }
const chainCache = new Map<string, ChainEntry>();

/** 失败冷却：按（来源, 编号, 音质, 取链方式）维度记住"刚才没成" */
interface NegativeEntry { failure: FailureKind; note: string; expiresAt: number; nonce: string; bypassed: boolean }
const negativeCache = new Map<string, NegativeEntry>();

/** injahow 只对网易平台生效 */
export const injahowApplicable = (options: OnlineChainOptions) => options.kind === 'netease' && options.useInjahow !== false;

/** 取链缓存键：同一首歌 + 同一取链方式 + 同一音质偏好 + 同一重试标记 */
export const chainKey = (options: OnlineChainOptions) => [
  options.kind, options.id, options.title ?? '', options.artist ?? '',
  options.useLx ? 'lx' : 'direct', lxQuality(options.br),
  injahowApplicable(options) ? 'inj' : '-',
  options.nonce ?? '', options.budgetMs ?? '',
].join('|');

/** 失败冷却键：不含重试标记，跨档位共享同一首歌的失败结论 */
export const failureKey = (options: OnlineChainOptions) => [
  options.kind, options.id, lxQuality(options.br), options.useLx ? 'lx' : 'direct',
].join('|');

/** 取链结果：直链与过程说明；失败时 chain 为 null，notes 说明每条线路为什么没成 */
export type ChainOutcome = { chain: OnlineChain | null; notes: string[]; failure?: FailureKind; httpStatus?: number };

/** 失败分类对应的负缓存时长（毫秒）：0 表示不缓存（用户取消、预算不足、4xx、未知异常） */
export const negativeTtlMs = (failure: FailureKind | undefined, httpStatus?: number): number => {
  switch (failure) {
    case 'no_match': case 'empty': case 'no_location': case 'lx_no_match': return NEGATIVE_TTL_NO_MATCH_MS;
    case 'request_timeout': case 'probe_timeout': case 'provider_timeout': case 'request_error': return NEGATIVE_TTL_TRANSIENT_MS;
    case 'http_error': return httpStatus && httpStatus < 500 ? 0 : NEGATIVE_TTL_SERVER_ERROR_MS;
    default: return 0;
  }
};

/** 清掉过期缓存条目，缓存条目数超过上限时按写入顺序淘汰 */
function pruneChainCache() {
  const now = Date.now();
  for (const [key, entry] of chainCache) if (entry.expiresAt <= now) chainCache.delete(key);
  for (const [key, entry] of negativeCache) if (entry.expiresAt <= now) negativeCache.delete(key);
  while (chainCache.size > MAX_CHAIN_CACHE_ENTRIES) {
    const oldest = chainCache.keys().next();
    if (oldest.done) break;
    chainCache.delete(oldest.value);
  }
  while (negativeCache.size > MAX_CHAIN_CACHE_ENTRIES) {
    const oldest = negativeCache.keys().next();
    if (oldest.done) break;
    negativeCache.delete(oldest.value);
  }
}

/** 取链（共享 in-flight）：命中缓存/在途请求时直接复用同一个 Promise */
export function getOnlineChainOutcome(options: OnlineChainOptions): Promise<ChainOutcome> {
  const key = chainKey(options);
  pruneChainCache();
  const hit = chainCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.outcome;

  // 失败冷却：同一首歌刚失败过就快速失败，不把上游再打一遍
  const negative = negativeCache.get(failureKey(options));
  if (negative && negative.expiresAt > Date.now()) {
    const sameNonce = (options.nonce ?? '') === negative.nonce;
    if (negative.bypassed || sameNonce) {
      return Promise.resolve({ chain: null, notes: ['失败冷却中：' + negative.note], failure: negative.failure });
    }
    // 新 nonce 只允许绕过负缓存一次，之后同歌进入 2s 冷却
    negative.bypassed = true;
    negative.expiresAt = Date.now() + FAILURE_COOLDOWN_MS;
  }

  const outcome = runChain(options).catch((): ChainOutcome => ({ chain: null, notes: ['取链异常'], failure: 'unknown' }));
  chainCache.set(key, { outcome, expiresAt: Date.now() + CHAIN_TTL_MS });
  // 取链失败不缓存成功链（下次重新取链），但不影响本次并发请求共享同一个 Promise
  void outcome.then(result => {
    if (result.chain) {
      // 任何新成功链都立即清掉同 key 的失败冷却
      negativeCache.delete(failureKey(options));
      return;
    }
    const current = chainCache.get(key);
    if (current && current.outcome === outcome) chainCache.delete(key);
    const ttl = negativeTtlMs(result.failure, result.httpStatus);
    if (ttl > 0 && result.failure) {
      negativeCache.set(failureKey(options), {
        failure: result.failure,
        note: result.notes[0] ?? '',
        expiresAt: Date.now() + ttl,
        nonce: options.nonce ?? '',
        bypassed: false,
      });
    }
  });
  return outcome;
}

/** 取链（只取直链部分）：与归因接口共用同一次上游取链 */
export async function getOnlineChain(options: OnlineChainOptions): Promise<OnlineChain | null> {
  return (await getOnlineChainOutcome(options)).chain;
}

/** 直链失效时作废缓存，下次取链重新解析（只影响这一条链，不清全局缓存） */
export function invalidateOnlineChain(options: OnlineChainOptions) {
  chainCache.delete(chainKey(options));
}

/** 清空取链缓存与失败冷却（测试用） */
export function resetOnlineChainCache() {
  chainCache.clear();
  negativeCache.clear();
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

/** 线路取链预算：留出字节验活的时间，否则链取到了也没机会验活 */
const legBudget = (deadlineAt: number) => Math.min(LX_LEG_BUDGET_MS, deadlineAt - Date.now() - MIN_PROBE_RESERVE_MS);

/**
 * injahow 线路：meting 取链 + 字节验活。
 * 第二次尝试只在第一次是网络异常 / HTTP 错误 / 超时时发生：
 * 200 空正文代表没有版权链（上游明确答复），重试没有意义；
 * 验活失败（拿到的不是音频）也不在本线路内重试，交由落雪线路接管。
 */
async function runInjahowLeg(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<SourceOutcome> {
  const startedAt = Date.now();
  const legBudgetMs = Math.min(INJAHOW_BUDGET_MS, deadlineAt - Date.now() - MIN_PROBE_RESERVE_MS);
  if (legBudgetMs < MIN_LEG_BUDGET_MS) return { draft: null, elapsedMs: 0, reason: '预算不足', failure: 'budget_exhausted' };
  // 线路自带取消控制器：外部取消（竞速落败）与线路超时都能中止在途请求
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onExternalAbort, { once: true });
  const reasons: string[] = [];
  let failure: FailureKind | undefined;
  let httpStatus: number | undefined;
  try {
    for (let attempt = 1; attempt <= INJAHOW_ATTEMPTS; attempt += 1) {
      const remain = deadlineAt - Date.now() - MIN_PROBE_RESERVE_MS;
      if (remain < MIN_LEG_BUDGET_MS) { reasons.push('预算不足'); failure = failure ?? 'budget_exhausted'; break; }
      // 单次取链的请求预算：既不超出线路预算，也不超出本次尝试的剩余时间
      const requestBudget = Math.max(MIN_LEG_BUDGET_MS, Math.min(INJAHOW_REQUEST_MS, legBudgetMs - (Date.now() - startedAt), remain));
      const attemptController = new AbortController();
      const onAttemptAbort = () => attemptController.abort();
      controller.signal.addEventListener('abort', onAttemptAbort, { once: true });
      let result: InjahowOutcome | null = null;
      try {
        const resolve = options.injahowResolve
          ?? ((input: { id: string; timeoutMs: number; fetcher: typeof fetch; signal: AbortSignal }) => resolveInjahowUrl(input));
        // 请求自身超时由取链实现兜底，这里再钳一层，保证尝试不会超出预算
        result = await within(resolve({ id: options.id, timeoutMs: requestBudget, fetcher, signal: attemptController.signal }), requestBudget);
        if (!result) attemptController.abort();
      } catch {
        result = null;
      } finally {
        controller.signal.removeEventListener('abort', onAttemptAbort);
      }
      if (!result) {
        reasons.push('取链超时');
        failure = failure ?? 'request_timeout';
        continue; // 超时值得再试一次
      }
      if (result.status !== 'ok') {
        reasons.push(result.status === 'empty' ? '无可用链接' : result.status === 'no_location' ? '重定向没有地址' : '取链失败');
        failure = failure ?? result.failure;
        httpStatus = httpStatus ?? (result.status === 'error' ? result.httpStatus : undefined);
        // 只有网络异常、HTTP 错误与超时才重试；200 空正文（无版权链）与重定向无地址都不重试
        const retryable = result.status === 'timeout' || result.status === 'error';
        if (!retryable) break;
        continue;
      }
      // 字节验活：Range 206 + 音频魔数，假链不算成功
      const probeBudget = Math.min(PROBE_TIMEOUT_MS, deadlineAt - Date.now());
      const probe = probeBudget <= 0
        ? { ok: false as const, failure: 'probe_timeout' as FailureKind }
        : await probeAudio(result.url, { fetcher, referer: refererFor(result.url), timeoutMs: probeBudget });
      if (!probe.ok) {
        reasons.push('字节验活失败');
        failure = failure ?? probe.failure;
        break; // 验活失败不在本线路内重试
      }
      const elapsedMs = Date.now() - startedAt;
      return {
        elapsedMs,
        reason: '',
        draft: {
          url: result.url,
          upstream: 'injahow',
          note: 'injahow 命中（取链 ' + elapsedMs + 'ms）',
          noteEn: 'injahow hit, chain ' + elapsedMs + 'ms',
        },
      };
    }
    return { draft: null, elapsedMs: Date.now() - startedAt, reason: reasons.join('、') || '无可用链接', failure, httpStatus };
  } catch {
    return { draft: null, elapsedMs: Date.now() - startedAt, reason: '取链异常', failure: failure ?? 'request_error' };
  } finally {
    signal.removeEventListener('abort', onExternalAbort);
  }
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
  if (!platform) return { quality, draft: null, elapsedMs: 0, reason: '平台 ' + options.kind + ' 暂不支持落雪取链', failure: 'no_match' };
  const budget = legBudget(deadlineAt);
  if (budget < MIN_LEG_BUDGET_MS) return { quality, draft: null, elapsedMs: 0, reason: '预算不足', failure: 'budget_exhausted' };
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
  // 线路自己返回 null 表示"这条线路没有链"，与"预算内没等到"要区分开
  let settled = false;
  try {
    const pending = (options.lxResolve ? options.lxResolve(lxOptions) : resolveLxUrl(lxOptions))
      .then(value => { settled = true; return value; }, error => { settled = true; throw error; });
    // 线路预算由本层兜底：即使取链实现不自己超时，也不会超出单线路预算
    result = await within(pending, budget);
    if (!result) {
      controller.abort();
      return {
        quality,
        draft: null,
        elapsedMs: Date.now() - startedAt,
        reason: settled ? '无链' : '取链超时',
        failure: settled ? 'lx_no_match' : 'provider_timeout',
      };
    }
  } catch {
    controller.abort();
    return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '取链异常', failure: 'provider_error' };
  } finally {
    signal.removeEventListener('abort', onExternalAbort);
  }
  if (!result?.url) return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '无链', failure: 'lx_no_match' };
  const probeBudget = Math.min(PROBE_TIMEOUT_MS, deadlineAt - Date.now());
  const probe = probeBudget <= 0
    ? { ok: false as const, failure: 'probe_timeout' as FailureKind }
    : await probeAudio(result.url, { fetcher, referer: refererFor(result.url), timeoutMs: probeBudget });
  if (!probe.ok) {
    return { quality, draft: null, elapsedMs: Date.now() - startedAt, reason: '字节验活失败', failure: probe.failure };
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
 * externalSignal 触发时两条线路一起中止（另一条来源已经赢了）。
 */
async function raceQualities(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
  externalSignal?: AbortSignal,
): Promise<{ draft: ChainDraft | null; notes: string[]; failures: SourceOutcome[] }> {
  const preferred = lxQuality(options.br) as LegQuality;
  const other: LegQuality = preferred === '320k' ? '128k' : '320k';
  const startedAt = Date.now();
  const controllers = new Map<LegQuality, AbortController>();
  const legs = [preferred, other].map(quality => {
    const controller = new AbortController();
    controllers.set(quality, controller);
    const promise = runLxLeg(quality, options, deadlineAt, fetcher, controller.signal)
      .catch(() => ({ quality, draft: null, elapsedMs: 0, reason: '取链异常', failure: 'provider_error' } as LegOutcome));
    return { quality, promise };
  });

  // 外部取消（另一条来源已赢）：两条线路一起停
  const onExternalAbort = () => { for (const controller of controllers.values()) controller.abort(); };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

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
  const failures: SourceOutcome[] = [];
  for (const outcome of outcomes) {
    if (!outcome.draft) { notes.push('落雪 ' + outcome.quality + ' ' + outcome.reason); failures.push(outcome); }
  }

  if (!winner) {
    // 两条线路都没出链：把还在跑的一条记为超时
    for (const leg of legs) {
      if (!outcomes.some(outcome => outcome.quality === leg.quality)) {
        controllers.get(leg.quality)?.abort();
        notes.push('落雪 ' + leg.quality + ' 超时');
        failures.push({ draft: null, elapsedMs: Date.now() - startedAt, reason: '超时', failure: 'provider_timeout' });
      }
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
    return { draft: null, notes, failures };
  }

  if (winner.quality === preferred) {
    // 请求音质先到：取消另一条线路，避免继续打上游
    controllers.get(other)?.abort();
    externalSignal?.removeEventListener('abort', onExternalAbort);
    return { draft: winner.draft, notes, failures };
  }

  // 备选音质先到：优先窗内等请求音质
  const preferPromise = pending.get(preferred);
  const remain = startedAt + PREFER_QUALITY_WINDOW_MS - Date.now();
  if (preferPromise && remain > 0) {
    const preferredOutcome = await within(preferPromise, remain);
    if (preferredOutcome?.draft) {
      controllers.get(other)?.abort();
      externalSignal?.removeEventListener('abort', onExternalAbort);
      return { draft: preferredOutcome.draft, notes, failures };
    }
    notes.push('落雪 ' + preferred + (preferredOutcome ? ' ' + preferredOutcome.reason : ' 未在优先窗内返回'));
    if (preferredOutcome && !preferredOutcome.draft) failures.push(preferredOutcome);
  }
  controllers.get(preferred)?.abort();
  externalSignal?.removeEventListener('abort', onExternalAbort);
  return { draft: winner.draft, notes, failures };
}

/**
 * 双源竞速：injahow 先发，落雪（pdone）错峰起步，两条来源并行竞速。
 * - injahow 在优先窗内出真链：直接用，落雪线路还没起或起了一半也一并停掉。
 * - injahow 优先窗内没出真链：起落雪双音质线路，谁先出真链用谁。
 * - injahow 提前失败（无可用链接 / 异常）：立刻起落雪，不让 injahow 拖住 pdone。
 * - 假链（字节验活不通过）不算成功，继续等另一条来源。
 */
async function raceInjahowAndLx(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
): Promise<{ draft: ChainDraft | null; notes: string[]; failures: SourceOutcome[] }> {
  const injahowController = new AbortController();
  const lxController = new AbortController();

  const injahowPromise = runInjahowLeg(options, deadlineAt, fetcher, injahowController.signal)
    .catch(() => ({ draft: null, elapsedMs: 0, reason: '取链异常', failure: 'request_error' } as SourceOutcome));

  // 落雪错峰起步：等 injahow 优先窗；injahow 提前失败则立刻起
  // provider=direct 时不起落雪线路：这一档只走 injahow 与兜底直链，与上一档是真正不同的来源
  const lxPromise = options.useLx ? (async () => {
    const gate = await new Promise<'window' | 'failed'>((resolve) => {
      const timer = setTimeout(() => resolve('window'), INJAHOW_HEDGE_DELAY_MS);
      void injahowPromise.then(outcome => {
        if (outcome.draft) return;
        clearTimeout(timer);
        resolve('failed');
      });
    });
    if (lxController.signal.aborted) return { draft: null, notes: [] as string[], failures: [] as SourceOutcome[] };
    const race = await raceQualities(options, deadlineAt, fetcher, lxController.signal);
    return { draft: race.draft, notes: gate === 'failed' ? ['injahow 提前失败，落雪提前起步', ...race.notes] : race.notes, failures: race.failures };
  })() : null;

  // 谁先拿到"验活通过"的链就用谁；一条来源失败不算结束，要等另一条
  const injahowState: { outcome: SourceOutcome | null } = { outcome: null };
  const injahowOutcome = (): SourceOutcome | null => injahowState.outcome;
  // 两条来源都失败时，把每条线路的原因留下来（页面据此提示"哪条链路没成"）
  const failures: string[] = [];
  const failed: SourceOutcome[] = [];
  const winner = await new Promise<{ from: 'injahow' | 'lx'; draft: ChainDraft; notes: string[] } | null>((resolve) => {
    let pending = lxPromise ? 2 : 1;
    const settle = (from: 'injahow' | 'lx', draft: ChainDraft | null, notes: string[], outcome?: SourceOutcome) => {
      pending -= 1;
      if (draft) {
        resolve({ from, draft, notes });
        // 落败那条来源就此中止，避免继续打上游
        if (from === 'injahow') lxController.abort(); else injahowController.abort();
        return;
      }
      failures.push(...notes);
      if (outcome) failed.push(outcome);
      if (pending === 0) resolve(null);
    };
    void injahowPromise.then(outcome => {
      injahowState.outcome = outcome;
      settle('injahow', outcome.draft, outcome.draft ? [] : ['injahow ' + outcome.reason], outcome.draft ? undefined : outcome);
    });
    if (lxPromise) void lxPromise.then(result => settle('lx', result.draft, result.notes, result.draft ? undefined : { draft: null, elapsedMs: 0, reason: result.notes.join('、'), failure: result.failures[0]?.failure }));
  });

  if (!winner) {
    return { draft: null, notes: [...failures, lxPromise ? 'injahow 与落雪都没有可用直链' : 'injahow 没有可用直链'], failures: failed };
  }
  if (winner.from === 'injahow') {
    return { draft: winner.draft, notes: [lxPromise ? '落雪线路中止（injahow 先到链）' : '落雪线路未启用（直链档）', ...winner.notes], failures: failed };
  }
  // 落雪赢：把 injahow 的结局写进过程说明（中止或失败）
  const outcome = injahowOutcome();
  const injahowNote = outcome?.draft ? 'injahow 线路中止（落雪先到链）' : 'injahow ' + (outcome?.reason ?? '无结论');
  return { draft: winner.draft, notes: [injahowNote, ...winner.notes], failures: failed };
}

/** 兜底链路：网易 outer（外链分享地址）/ 酷我直链，只在还剩预算时尝试 */
async function fallbackChain(
  options: OnlineChainOptions,
  deadlineAt: number,
  fetcher: typeof fetch,
): Promise<{ draft: ChainDraft | null; notes: string[]; failure?: FailureKind }> {
  const notes: string[] = [];
  const remain = () => deadlineAt - Date.now();
  if (remain() < FALLBACK_MIN_REMAIN_MS) return { draft: null, notes, failure: 'budget_exhausted' };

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
    const probe = probeBudget <= 0
      ? { ok: false as const, failure: 'probe_timeout' as FailureKind }
      : await probeAudio(url, { fetcher, referer: 'https://music.163.com/', timeoutMs: probeBudget });
    if (probe.ok) {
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
    const probe = probeBudget <= 0
      ? { ok: false as const, failure: 'probe_timeout' as FailureKind }
      : await probeAudio(url, { fetcher, referer: 'https://www.kuwo.cn/', timeoutMs: probeBudget });
    if (probe.ok) {
      notes.push('酷我直链兜底');
      return { draft: { url, upstream: 'kuwo', note: '酷我直链兜底', noteEn: 'fallback kuwo direct' }, notes };
    }
    notes.push('酷我直链字节验活失败');
  }
  return { draft: null, notes, failure: 'fallback_failed' };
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

/** 失败分类的优先级：先看是不是"没等到"，再看是不是"明确没有" */
const FAILURE_PRIORITY: FailureKind[] = [
  'request_timeout', 'probe_timeout', 'provider_timeout', 'budget_exhausted',
  'request_error', 'provider_error', 'http_error',
  'probe_non_audio', 'probe_status',
  'no_match', 'empty', 'no_location', 'lx_no_match',
  'fallback_failed', 'cancelled', 'unknown',
];

/** 从各线路的失败里挑一个最有解释力的分类 */
export const pickFailure = (failures: SourceOutcome[]): FailureKind | undefined => {
  const kinds = new Set(failures.map(item => item.failure).filter(Boolean) as FailureKind[]);
  for (const kind of FAILURE_PRIORITY) if (kinds.has(kind)) return kind;
  return kinds.size ? [...kinds][0] : undefined;
};

/**
 * 取链主流程：双源竞速（网易）→ 落雪双音质（酷我 / QQ）→ 网易/酷我兜底，全程受总预算约束。
 * 返回 chain 为 null 表示这首歌暂时没有可用直链，notes 说明每条线路为什么没成（供归因与排查）。
 */
async function runChain(options: OnlineChainOptions): Promise<ChainOutcome> {
  const startedAt = Date.now();
  const budget = Math.max(2000, Math.min(options.budgetMs ?? CHAIN_BUDGET_MS, CHAIN_BUDGET_MS));
  const deadlineAt = startedAt + budget;
  const fetcher = boundFetch(options.fetcher ?? fetch);
  const notes: string[] = [];
  const failures: SourceOutcome[] = [];

  if (injahowApplicable(options)) {
    // 网易平台：injahow 与落雪双源竞速
    const race = await raceInjahowAndLx(options, deadlineAt, fetcher);
    notes.push(...race.notes);
    failures.push(...race.failures);
    if (race.draft) {
      const chain = finalize(race.draft, notes, startedAt);
      options.log?.('[chain] hit', JSON.stringify({ id: options.id, br: options.br, provider: options.useLx ? 'lx' : 'direct', upstream: chain.upstream, quality: chain.quality ?? '', totalMs: Date.now() - startedAt }));
      return { chain, notes };
    }
  } else if (options.useLx) {
    if (lxPlatform(options.kind)) {
      const race = await raceQualities(options, deadlineAt, fetcher);
      notes.push(...race.notes);
      failures.push(...race.failures);
      if (race.draft) {
        const chain = finalize(race.draft, notes, startedAt);
        options.log?.('[chain] hit', JSON.stringify({ id: options.id, br: options.br, provider: 'lx', upstream: chain.upstream, quality: chain.quality ?? '', totalMs: Date.now() - startedAt }));
        return { chain, notes };
      }
    } else {
      notes.push('平台 ' + options.kind + ' 暂不支持落雪取链');
      failures.push({ draft: null, elapsedMs: 0, reason: '平台不支持', failure: 'no_match' });
    }
  }

  const fallback = await fallbackChain(options, deadlineAt, fetcher);
  notes.push(...fallback.notes);
  if (fallback.draft) {
    const chain = finalize(fallback.draft, notes, startedAt);
    options.log?.('[chain] hit', JSON.stringify({ id: options.id, br: options.br, provider: 'fallback', upstream: chain.upstream, quality: chain.quality ?? '', totalMs: Date.now() - startedAt }));
    return { chain, notes };
  }
  if (fallback.failure) failures.push({ draft: null, elapsedMs: 0, reason: fallback.failure, failure: fallback.failure });
  notes.push('没有可用直链');
  const failure = pickFailure(failures);
  const httpStatus = failures.find(item => item.httpStatus)?.httpStatus;
  options.log?.('[chain] miss', JSON.stringify({
    id: options.id, br: options.br, provider: options.useLx ? 'lx' : 'direct',
    failure: failure ?? 'unknown', totalMs: Date.now() - startedAt,
    legs: failures.map(item => ({ reason: item.reason, ms: item.elapsedMs })),
  }));
  return { chain: null, notes, failure, httpStatus };
}

/** 取链（只取直链）：失败返回 null */
export async function resolveOnlineChain(options: OnlineChainOptions): Promise<OnlineChain | null> {
  return (await runChain(options)).chain;
}

/** 取链（含过程说明）：失败时 notes 说明每条线路的原因 */
export async function resolveOnlineChainOutcome(options: OnlineChainOptions): Promise<ChainOutcome> {
  return runChain(options);
}
