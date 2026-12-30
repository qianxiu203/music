import { beforeEach, describe, expect, it } from 'vitest';
import { clearPlayRecords, createPlayRecorder, formatSummary, hostOf, playRecords } from '../src/telemetry';

beforeEach(() => {
  clearPlayRecords();
});

describe('点击级埋点', () => {
  it('按点击与档位两级记录阶段事件', () => {
    const recorder = createPlayRecorder('黄昏 - 周传雄');
    recorder.mark('click', 'netease');
    const attemptId = recorder.beginAttempt(0, '重新取链', '320k/lx');
    recorder.mark('audio_request_start', 'host=127.0.0.1', attemptId);
    recorder.mark('response', 'status=200', attemptId);
    recorder.mark('loadedmetadata', undefined, attemptId);
    recorder.mark('playing', undefined, attemptId);
    recorder.mark('progress', 'currentTime=0.51', attemptId);
    recorder.endAttempt(attemptId, 'playing');
    recorder.finish('success');

    const record = recorder.record();
    expect(record.result).toBe('success');
    expect(record.attempts.length).toBe(1);
    expect(record.attempts[0].outcome).toBe('playing');
    const stages = record.attempts[0].events.map(event => event.stage);
    expect(stages).toContain('audio_request_start');
    expect(stages).toContain('response');
    expect(stages).toContain('playing');
    expect(stages).toContain('progress');
    // 点击级事件（没有档位）在点击记录里
    expect(record.events.some(event => event.stage === 'click')).toBe(true);
  });

  it('首字节、出声与进度分别计时', () => {
    const recorder = createPlayRecorder('测试');
    const attemptId = recorder.beginAttempt(0, '重新取链', '320k/lx');
    recorder.mark('response', 'status=200', attemptId);
    recorder.mark('playing', undefined, attemptId);
    recorder.mark('progress', 'currentTime=0.60', attemptId);
    const record = recorder.record();
    expect(record.firstByteMs).toBeTypeOf('number');
    expect(record.playingMs).toBeTypeOf('number');
    expect(record.progressMs).toBeTypeOf('number');
    expect(record.playingMs! >= record.firstByteMs!).toBe(true);
    expect(record.progressMs! >= record.playingMs!).toBe(true);
  });

  it('一次点击只统计一次最终结果', () => {
    const recorder = createPlayRecorder('测试');
    recorder.finish('failure', 'lx_no_match');
    recorder.finish('success');
    const record = recorder.record();
    expect(record.result).toBe('success');
    expect(record.failure).toBeUndefined();
  });

  it('失败时留下分类', () => {
    const recorder = createPlayRecorder('测试');
    const attemptId = recorder.beginAttempt(0, '重新取链', '320k/lx');
    recorder.endAttempt(attemptId, 'error', 'code=4');
    recorder.finish('failure', 'request_timeout');
    const record = recorder.record();
    expect(record.result).toBe('failure');
    expect(record.failure).toBe('request_timeout');
    expect(record.attempts[0].failure).toBe('code=4');
  });

  it('记录保留在全局列表里，最多 20 条', () => {
    for (let index = 0; index < 25; index += 1) createPlayRecorder('歌曲 ' + index);
    expect(playRecords().length).toBe(20);
    expect(playRecords()[0].track).toBe('歌曲 5');
  });
});

describe('埋点脱敏', () => {
  it('只保留主机名', () => {
    expect(hostOf('https://m7.music.126.net/song/1.mp3?token=secret')).toBe('m7.music.126.net');
    expect(hostOf('/api/audio?kind=netease&id=1')).toBe('local');
    expect(hostOf('')).toBe('local');
  });

  it('诊断摘要里没有完整直链与查询参数', () => {
    const recorder = createPlayRecorder('黄昏 - 周传雄');
    const attemptId = recorder.beginAttempt(0, '重新取链', '320k/lx');
    recorder.mark('audio_request_start', 'host=m7.music.126.net', attemptId);
    recorder.finish('failure', 'request_timeout');
    const summary = recorder.summary();
    expect(summary).toContain(recorder.diagnosticId);
    expect(summary).toContain('黄昏');
    expect(summary).toContain('取链超时');
    expect(summary).not.toContain('http');
    expect(summary).not.toContain('token=');
    expect(summary).not.toContain('&');
  });

  it('摘要按档位列出阶段时间线', () => {
    const recorder = createPlayRecorder('测试');
    const attemptId = recorder.beginAttempt(0, '重新取链', '320k/lx');
    recorder.mark('audio_request_start', 'host=127.0.0.1', attemptId);
    recorder.mark('playing', undefined, attemptId);
    recorder.finish('success');
    const summary = formatSummary(recorder.record());
    expect(summary).toContain('第 1 档 重新取链');
    expect(summary).toContain('发出音频请求');
    expect(summary).toContain('开始出声');
  });
});
