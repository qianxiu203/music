import { describe, expect, it } from 'vitest';
import { ATTEMPT_BUDGETS, ATTEMPT_WATCHDOGS, TOTAL_ATTEMPT_MS, attemptLadder, attemptQuery, silentWavUrl } from '../src/playback';

const base = 'https://tingyu-music.example.workers.dev/api/audio?kind=netease&id=190072&br=320&provider=lx&title=%E9%BB%84%E6%98%8F&artist=%E5%91%A8%E4%BC%A0%E9%9B%84';

describe('播放尝试档位', () => {
  it('三档依次换链、换音质、换来源', () => {
    const plans = attemptLadder(base);
    expect(plans.length).toBe(3);
    expect(plans[0].br).toBe('320');
    expect(plans[0].provider).toBe('lx');
    expect(plans[1].br).toBe('128');
    expect(plans[1].provider).toBe('lx');
    expect(plans[2].provider).toBe('direct');
  });

  it('每一档的 t 标记都不同，服务端会重新取链', () => {
    const plans = attemptLadder(base);
    const marks = plans.map(plan => plan.nonce);
    expect(new Set(marks).size).toBe(3);
  });

  it('档位预算与看门狗逐档收紧，总时限不长', () => {
    expect(ATTEMPT_BUDGETS[0]).toBeGreaterThan(ATTEMPT_BUDGETS[1]);
    expect(ATTEMPT_WATCHDOGS[0]).toBeGreaterThan(ATTEMPT_WATCHDOGS[1]);
    // 三档叠加也要明显短于「卡 30 秒」
    expect(ATTEMPT_WATCHDOGS.reduce((sum, value) => sum + value, 0)).toBeLessThan(30000);
    expect(TOTAL_ATTEMPT_MS).toBeLessThanOrEqual(ATTEMPT_WATCHDOGS.reduce((sum, value) => sum + value, 0));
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

  it('不同档位的参数不同，不会命中同一份取链缓存', () => {
    const plans = attemptLadder(base);
    const queries = plans.map(plan => attemptQuery(base, plan));
    expect(new Set(queries).size).toBe(3);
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
