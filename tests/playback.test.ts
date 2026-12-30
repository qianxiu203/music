import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_BUDGETS,
  ATTEMPT_WATCHDOGS,
  MAX_ATTEMPTS,
  TOTAL_ATTEMPT_MS,
  attemptLadder,
  attemptQuery,
  attemptWatchdog,
  silentWavUrl,
} from '../src/playback';

const base = 'https://tingyu-music.example.workers.dev/api/audio?kind=netease&id=190072&br=320&provider=lx&title=%E9%BB%84%E6%98%8F&artist=%E5%91%A8%E4%BC%A0%E9%9B%84';

describe('播放尝试档位', () => {
  it('一次点击最多两轮整链', () => {
    const plans = attemptLadder(base);
    expect(plans.length).toBe(2);
    expect(MAX_ATTEMPTS).toBe(2);
    expect(plans.length).toBe(MAX_ATTEMPTS);
  });

  it('第一档沿用原音质与原来源，第二档降到 128 并换直链来源', () => {
    const plans = attemptLadder(base);
    expect(plans[0].br).toBe('320');
    expect(plans[0].provider).toBe('lx');
    expect(plans[1].br).toBe('128');
    expect(plans[1].provider).toBe('direct');
  });

  it('每一档的 t 标记都不同，服务端会重新取链', () => {
    const plans = attemptLadder(base);
    const marks = plans.map(plan => plan.nonce);
    expect(new Set(marks).size).toBe(2);
    expect(marks[0]).not.toBe(marks[1]);
  });

  it('单次点击总时限是 14s', () => {
    expect(TOTAL_ATTEMPT_MS).toBe(14000);
  });

  it('档位预算与看门狗逐档收紧，总时限不长', () => {
    expect(ATTEMPT_BUDGETS[0]).toBeGreaterThan(ATTEMPT_BUDGETS[1]);
    expect(ATTEMPT_WATCHDOGS[0]).toBeGreaterThan(ATTEMPT_WATCHDOGS[1]);
    expect(ATTEMPT_WATCHDOGS[0]).toBe(9000);
    expect(ATTEMPT_WATCHDOGS[1]).toBe(5500);
    expect(ATTEMPT_BUDGETS[0]).toBe(8000);
    expect(ATTEMPT_BUDGETS[1]).toBe(5000);
  });

  it('第二档看门狗按单次点击的剩余时间收紧，总等待不超过 14s', () => {
    const deadline = Date.now() + TOTAL_ATTEMPT_MS;
    const first = attemptWatchdog(0, deadline);
    expect(first).toBe(ATTEMPT_WATCHDOGS[0]);
    // 第一档用满看门狗后，第二档只剩 14s - 9s = 5s
    const second = attemptWatchdog(1, deadline - first);
    expect(second).toBeLessThanOrEqual(TOTAL_ATTEMPT_MS - first);
    expect(second).toBeGreaterThan(0);
    expect(first + second).toBeLessThanOrEqual(TOTAL_ATTEMPT_MS);
  });

  it('看门狗不会超过单次点击的剩余时间', () => {
    const soon = Date.now() + 1200;
    expect(attemptWatchdog(0, soon)).toBeLessThanOrEqual(1200);
    expect(attemptWatchdog(0, soon)).toBeGreaterThan(0);
    expect(attemptWatchdog(1, Date.now() - 10)).toBe(0);
  });
});

describe('尝试参数', () => {
  it('归因接口与音频接口用同一组参数', () => {
    const plans = attemptLadder(base);
    const query = attemptQuery(base, plans[0]);
    expect(attemptQuery(base, plans[0])).toBe(query);
    const params = new URLSearchParams(query);
    expect(params.get('kind')).toBe('netease');
    expect(params.get('id')).toBe('190072');
    expect(params.get('br')).toBe('320');
    expect(params.get('provider')).toBe('lx');
    expect(params.get('budget')).toBe(String(ATTEMPT_BUDGETS[0]));
    expect(params.get('t')).toBe(plans[0].nonce);
  });

  it('两档参数不同，不会命中同一份取链缓存', () => {
    const plans = attemptLadder(base);
    const queries = plans.map(plan => attemptQuery(base, plan));
    expect(new Set(queries).size).toBe(2);
  });
});

describe('iOS 手势解锁片源', () => {
  it('是合法的 WAV data URI', () => {
    const url = silentWavUrl();
    expect(url.startsWith('data:audio/wav;base64,')).toBe(true);
    const bytes = Buffer.from(url.split(',')[1], 'base64');
    expect(bytes.subarray(0, 4).toString()).toBe('RIFF');
    expect(bytes.subarray(8, 12).toString()).toBe('WAVE');
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
  });
});
