import { describe, expect, it } from 'vitest';
import { sourceLabel, trackKey, upstreamLabel } from '../src/types';

describe('来源标签', () => {
  it('injahow / 落雪 / 兜底各自有独立标签', () => {
    expect(upstreamLabel('injahow')).toBe('injahow 音源');
    expect(upstreamLabel('lx')).toBe('落雪音源');
    expect(upstreamLabel('outer')).toBe('网易兜底');
    expect(upstreamLabel('kuwo')).toBe('酷我直链');
    expect(upstreamLabel('netease')).toBe('网易直链');
    expect(upstreamLabel('none')).toBe('无可用直链');
    expect(upstreamLabel('别的')).toBe('未知来源');
  });

  it('播放来源标签区分本地曲库与在线来源', () => {
    expect(sourceLabel('library')).toBe('本地曲库');
    expect(sourceLabel('kuwo')).toBe('酷我在线');
    expect(sourceLabel('netease')).toBe('网易在线');
  });

  it('歌曲键按来源与编号区分', () => {
    expect(trackKey({ id: '1', title: '晴天', artist: '周杰伦', source: 'netease' }))
      .toBe(trackKey({ id: '1', title: '晴天', artist: '周杰伦', source: 'netease' }));
    expect(trackKey({ id: '1', title: '晴天', artist: '周杰伦', source: 'netease' }))
      .not.toBe(trackKey({ id: '1', title: '晴天', artist: '周杰伦', source: 'kuwo' }));
  });
});
