/**
 * 播放埋点：按"点击"与"档位"两级记录起播链路上的每个阶段。
 *
 * 一次点击（playId）里最多两档（attemptId），每档记录这些阶段：
 *   audio_request_start → response（拿到首字节/响应头）→ loadedmetadata → canplay
 *   → playing（Safari 真正开始出声）→ progress（currentTime 首次超过 0.5s）
 *   → error（媒体错误码 + readyState + networkState）/ timeout / cancelled
 *
 * 埋点只做诊断，不参与播放决策；写入的每条信息都经过脱敏：
 * 只保留上游主机名，不落完整直链、不落查询参数与凭据。
 */
import { failureLabel } from './types';

/** 阶段名 */
export type PlayStage =
  | 'click' | 'resolve_start' | 'resolve_end' | 'audio_request_start' | 'response'
  | 'loadedmetadata' | 'canplay' | 'playing' | 'progress' | 'error'
  | 'timeout' | 'cancelled' | 'recovery' | 'attribution' | 'attempt_end' | 'click_end';

/** 一条阶段事件 */
export type PlayEvent = {
  playId: string;
  attemptId: string;
  stage: PlayStage;
  /** 相对点击时刻的毫秒数 */
  at: number;
  /** 脱敏后的补充说明（不得包含完整直链或查询参数） */
  detail?: string;
};

/** 一档尝试的记录 */
export type AttemptRecord = {
  attemptId: string;
  index: number;
  label: string;
  /** 音质与来源，便于区分"换音质换来源" */
  plan: string;
  events: PlayEvent[];
  outcome: 'pending' | 'playing' | 'error' | 'timeout' | 'blocked';
  failure?: string;
};

/** 一次点击的完整记录 */
export type ClickRecord = {
  playId: string;
  /** 诊断 ID：失败时展示给用户，报告里按它对时间线 */
  diagnosticId: string;
  track: string;
  startedAt: number;
  events: PlayEvent[];
  attempts: AttemptRecord[];
  /** 按点击统计的最终结论：一次点击只算一次 */
  result: 'pending' | 'success' | 'failure';
  failure?: string;
  /** 首次出声耗时（毫秒），成功时给出 */
  firstByteMs?: number;
  playingMs?: number;
  progressMs?: number;
};

/** 最多保留的点击记录条数 */
const MAX_RECORDS = 20;
/** 全局记录：浏览器里可用 window.__tingyuDiagnostics 读取 */
const records: ClickRecord[] = [];

/** 读取最近的点击记录（浏览器控制台可用） */
export const playRecords = (): ClickRecord[] => records.slice();

/** 清空记录（测试与重新测量时用） */
export const clearPlayRecords = () => { records.length = 0; };

/** 只保留主机名：诊断信息里不出现完整直链与查询参数 */
export const hostOf = (url: string): string => {
  try {
    return new URL(url, 'https://local').hostname || 'local';
  } catch {
    return 'unknown';
  }
};

/** 生成短诊断 ID */
const newDiagnosticId = () => {
  const random = Math.random().toString(36).slice(2, 6);
  return 'p' + Date.now().toString(36).slice(-4) + random;
};

/** 一次点击的记录器 */
export type PlayRecorder = {
  readonly playId: string;
  readonly diagnosticId: string;
  /** 记录一个阶段事件 */
  mark: (stage: PlayStage, detail?: string, attemptId?: string) => void;
  /** 开一档尝试，返回 attemptId */
  beginAttempt: (index: number, label: string, plan: string) => string;
  /** 结束一档尝试 */
  endAttempt: (attemptId: string, outcome: AttemptRecord['outcome'], failure?: string) => void;
  /** 结束整次点击（一次点击只统计一次结果） */
  finish: (result: 'success' | 'failure', failure?: string) => void;
  /** 当前记录 */
  record: () => ClickRecord;
  /** 可复制的诊断摘要 */
  summary: () => string;
};

/** 创建一次点击的记录器 */
export const createPlayRecorder = (track: string): PlayRecorder => {
  const playId = newDiagnosticId();
  const diagnosticId = playId;
  const startedAt = Date.now();
  const record: ClickRecord = {
    playId,
    diagnosticId,
    track,
    startedAt,
    events: [],
    attempts: [],
    result: 'pending',
  };
  records.push(record);
  while (records.length > MAX_RECORDS) records.shift();

  const attemptById = new Map<string, AttemptRecord>();

  const mark = (stage: PlayStage, detail?: string, attemptId = '') => {
    const event: PlayEvent = { playId, attemptId, stage, at: Date.now() - startedAt, detail };
    record.events.push(event);
    const attempt = attemptById.get(attemptId);
    if (attempt) attempt.events.push(event);
    if (stage === 'response' && record.firstByteMs === undefined) record.firstByteMs = event.at;
    if (stage === 'playing' && record.playingMs === undefined) record.playingMs = event.at;
    if (stage === 'progress' && record.progressMs === undefined) record.progressMs = event.at;
  };

  const beginAttempt = (index: number, label: string, plan: string) => {
    const attemptId = playId + '-' + index;
    const attempt: AttemptRecord = { attemptId, index, label, plan, events: [], outcome: 'pending' };
    record.attempts.push(attempt);
    attemptById.set(attemptId, attempt);
    return attemptId;
  };

  const endAttempt = (attemptId: string, outcome: AttemptRecord['outcome'], failure?: string) => {
    const attempt = attemptById.get(attemptId);
    if (!attempt) return;
    attempt.outcome = outcome;
    attempt.failure = failure;
    mark('attempt_end', outcome + (failure ? ' · ' + failure : ''), attemptId);
  };

  const finish = (result: 'success' | 'failure', failure?: string) => {
    record.result = result;
    record.failure = failure;
    mark('click_end', result + (failure ? ' · ' + failure : ''));
  };

  const summary = () => formatSummary(record);

  return { playId, diagnosticId, mark, beginAttempt, endAttempt, finish, record: () => record, summary };
};

/** 阶段名的中文说明 */
const stageLabel: Record<PlayStage, string> = {
  click: '点击',
  resolve_start: '开始解析来源',
  resolve_end: '来源解析完成',
  audio_request_start: '发出音频请求',
  response: '收到响应',
  loadedmetadata: '读到媒体信息',
  canplay: '可以播放',
  playing: '开始出声',
  progress: '进度前进',
  error: '出错',
  timeout: '超时',
  cancelled: '已取消',
  recovery: '恢复重试',
  attribution: '来源识别',
  attempt_end: '本档结束',
  click_end: '本次点击结束',
};

/** 生成可复制的诊断摘要（不含完整直链与查询参数） */
export const formatSummary = (record: ClickRecord): string => {
  const lines: string[] = [];
  lines.push('听屿播放诊断 ' + record.diagnosticId);
  lines.push('歌曲：' + record.track);
  lines.push('结果：' + (record.result === 'success' ? '成功' : record.result === 'failure' ? '失败' : '进行中')
    + (record.failure ? '（' + failureLabel(record.failure) + ' ' + record.failure + '）' : ''));
  lines.push('首字节 ' + (record.firstByteMs ?? '-') + 'ms · 出声 ' + (record.playingMs ?? '-') + 'ms · 进度 ' + (record.progressMs ?? '-') + 'ms');
  for (const attempt of record.attempts) {
    lines.push('第 ' + (attempt.index + 1) + ' 档 ' + attempt.label + '（' + attempt.plan + '）：'
      + attempt.events.map(event => stageLabel[event.stage] + ' ' + event.at + 'ms' + (event.detail ? ' ' + event.detail : '')).join(' → '));
  }
  const outside = record.events.filter(event => !event.attemptId);
  if (outside.length) {
    lines.push('点击流程：' + outside.map(event => stageLabel[event.stage] + ' ' + event.at + 'ms' + (event.detail ? ' ' + event.detail : '')).join(' → '));
  }
  return lines.join('\n');
};
