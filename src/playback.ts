/**
 * 页面播放的尝试策略：一次取链失败时逐级换链、换音质、换来源，而不是一次失败就放弃。
 *
 * 每一档都带自己的 t 标记与取链预算：
 *   - t 不同 → 服务端取链缓存键不同 → 每一档都真的重新取链，不会复用上一档的死链；
 *   - 归因接口与音频接口用同一组参数 → 两边共用同一次服务端取链，上游只被打一次。
 */

/** 一次起播尝试的结局 */
export type AttemptResult = 'playing' | 'error' | 'timeout' | 'blocked';

/** 播放尝试档位 */
export type AttemptPlan = { br: string; provider: string; budget: number; nonce: string; label: string };

/** 整轮尝试的总时限（毫秒）：多档重试叠加也不能变成长时间死等 */
export const TOTAL_ATTEMPT_MS = 20000;
/** 各档的服务端取链预算（毫秒）：第一档给足，后面的档位收紧以便快速失败 */
export const ATTEMPT_BUDGETS = [8000, 6000, 6000];
/** 各档的看门狗（毫秒）：服务端预算用尽仍无响应就放弃这一档 */
export const ATTEMPT_WATCHDOGS = [10000, 8000, 8000];

/**
 * 播放尝试档位表：
 *   1) 原音质原来源重新取链（上游抽一次风时最有效）；
 *   2) 降到 128k 换一条音质线路；
 *   3) provider=direct，绕掉落雪线路，只走 injahow 与兜底直链。
 */
export const attemptLadder = (baseUrl: string): AttemptPlan[] => {
  const url = new URL(baseUrl);
  const br = url.searchParams.get('br') ?? '320';
  const provider = url.searchParams.get('provider') ?? 'lx';
  const stamp = Date.now().toString(36);
  return [
    { br, provider, budget: ATTEMPT_BUDGETS[0], nonce: 'a0-' + stamp, label: '重新取链' },
    { br: '128', provider, budget: ATTEMPT_BUDGETS[1], nonce: 'a1-' + stamp, label: '换音质' },
    { br, provider: 'direct', budget: ATTEMPT_BUDGETS[2], nonce: 'a2-' + stamp, label: '换来源' },
  ];
};

/** 尝试参数（query string）：归因接口与音频接口必须完全一致，两边才会共用同一次服务端取链 */
export const attemptQuery = (baseUrl: string, plan: AttemptPlan): string => {
  const url = new URL(baseUrl);
  url.searchParams.set('br', plan.br);
  url.searchParams.set('provider', plan.provider);
  url.searchParams.set('budget', String(plan.budget));
  url.searchParams.set('t', plan.nonce);
  return url.searchParams.toString();
};

/** iOS Safari 解锁用的静音 WAV（8kHz/8bit/0.1s）：必须在用户手势的同一个任务里 play() 一次 */
export const silentWavUrl = (): string => {
  const samples = 800;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => { for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + samples, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
  ascii(36, 'data'); view.setUint32(40, samples, true);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return 'data:audio/wav;base64,' + btoa(binary);
};
