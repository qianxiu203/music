import { describe, expect, it } from 'vitest';
import { matchSearch, matchTrack, parseKuwo, qqId } from '../worker/catalog';
import { isAudio } from '../worker/media';
import { normalize, trackKey, type Track } from '../src/types';
import { parseCsvLine, parseImportFile } from '../src/import';

describe('QQ 链接识别', () => {
  it('接受 ryqq 与 ryqq_v2 歌单链接', () => {
    expect(qqId('https://y.qq.com/n/ryqq/playlist/8796320061')).toBe('8796320061');
    expect(qqId('https://y.qq.com/n/ryqq_v2/playlist/8796320061/')).toBe('8796320061');
  });
  it('拒绝其他域名与路径', () => {
    expect(qqId('https://evil.example.com/n/ryqq/playlist/8796320061')).toBeNull();
    expect(qqId('https://y.qq.com/n/song/123')).toBeNull();
    expect(qqId('not a link')).toBeNull();
    expect(qqId('https://y.qq.com@evil.com/n/ryqq/playlist/1')).toBeNull();
  });
});

describe('酷我非标准 JSON 解析', () => {
  const raw = "{'RN':'5','abslist':[{'MUSICRID':'MUSIC_252634','SONGNAME':'晴天&nbsp;(伴奏)','ARTIST':'周杰伦','ALBUM':'叶惠美'}]}";
  it('解析单引号键与值', () => {
    const parsed = parseKuwo(raw) as { RN: string; abslist: { MUSICRID: string; SONGNAME: string }[] };
    expect(parsed.RN).toBe('5');
    expect(parsed.abslist[0].MUSICRID).toBe('MUSIC_252634');
    expect(parsed.abslist[0].SONGNAME).toBe('晴天 (伴奏)');
  });
  it('解析标准 JSON 也不出错', () => {
    expect(parseKuwo('{"code":200,"list":[1,2]}')).toEqual({ code: 200, list: [1, 2] });
  });
});

describe('匹配逻辑：保留原始信息，避免同名错配', () => {
  const library: Track[] = [
    { id: 'a1', title: '晴天', artist: '周杰伦', source: 'library' },
    { id: 'a2', title: '晴天', artist: '别人', source: 'library' },
  ];
  it('优先来源+编号匹配', () => {
    const track: Track = { id: 'a2', title: '晴天', artist: '别人', source: 'library' };
    expect(matchTrack(track, library)?.id).toBe('a2');
  });
  it('无编号时按歌名匹配', () => {
    const track: Track = { id: 'qq-x', title: '晴 天 ', artist: '周杰伦', source: 'qq' };
    expect(matchTrack(track, library)?.id).toBe('a1');
    // 空格不同也能匹配上同一首歌
    expect(matchTrack({ ...track, title: '晴天' }, [{ ...library[0], title: '晴 天 ' }])?.id).toBe('a1');
  });
  it('在线搜索匹配要求歌名和歌手一致', () => {
    const results: Track[] = [
      { id: 'kw-1', title: '晴天', artist: '周杰伦', source: 'kuwo' },
      { id: 'kw-2', title: '晴天', artist: '翻唱小王', source: 'kuwo' },
    ];
    const track: Track = { id: 'qq-x', title: '晴天', artist: '周杰伦', source: 'qq' };
    expect(matchSearch(track, results)?.id).toBe('kw-1');
    expect(matchSearch({ ...track, artist: '不认识的人' }, results)).toBeNull();
  });
});

describe('音频魔数校验', () => {
  it('识别常见音频头', () => {
    expect(isAudio(new TextEncoder().encode('ID3\x04\x00'))).toBe(true);
    expect(isAudio(new TextEncoder().encode('fLaC....'))).toBe(true);
    expect(isAudio(new TextEncoder().encode('OggS....'))).toBe(true);
    expect(isAudio(new Uint8Array([255, 240, 1, 2]))).toBe(true);
  });
  it('拒绝 HTML 错误页（网易 VIP 假活链场景）', () => {
    expect(isAudio(new TextEncoder().encode('<!DOCTYPE html>'))).toBe(false);
    expect(isAudio(new TextEncoder().encode('{"code":-462}'))).toBe(false);
  });
});

describe('导入文件解析', () => {
  it('JSON 数组', () => {
    const preview = parseImportFile('[{"title":"晴天","artist":"周杰伦"}]');
    expect(preview.tracks).toEqual([{ id: '晴天|周杰伦', title: '晴天', artist: '周杰伦', source: 'file' }]);
  });
  it('JSON 对象带 tracks 字段与标题', () => {
    const preview = parseImportFile('{"title":"我的歌","tracks":[{"name":"海阔天空","singer":"Beyond"}]}');
    expect(preview.title).toBe('我的歌');
    expect(preview.tracks[0].title).toBe('海阔天空');
    expect(preview.tracks[0].artist).toBe('Beyond');
  });
  it('CSV 带表头与引号转义', () => {
    const csv = '歌名,歌手\n"晴天, 伴奏","周杰伦"\n"他说""好""","林俊杰"';
    const preview = parseImportFile(csv);
    expect(preview.tracks[0].title).toBe('晴天, 伴奏');
    expect(preview.tracks[0].artist).toBe('周杰伦');
    expect(preview.tracks[1].title).toBe('他说"好"');
  });
  it('CSV 引号内逗号与换行', () => {
    expect(parseCsvLine('"a, b",c')).toEqual(['a, b', 'c']);
  });
  it('逐行文本支持 歌名 - 歌名 与制表符', () => {
    const preview = parseImportFile('晴天 - 周杰伦\n倔强\t五月天\n# 注释行忽略');
    expect(preview.tracks.length).toBe(2);
    expect(preview.tracks[0]).toEqual({ id: '晴天|周杰伦', title: '晴天', artist: '周杰伦', source: 'file' });
    expect(preview.tracks[1].artist).toBe('五月天');
  });
  it('空文件与无效格式给出中文错误', () => {
    expect(() => parseImportFile('  ')).toThrow('文件是空的');
    expect(() => parseImportFile('{"foo":1}')).toThrow();
  });
});

describe('工具函数', () => {
  it('trackKey 区分来源', () => {
    expect(trackKey({ id: '1', title: 'a', artist: 'b', source: 'qq' })).toBe('qq:1');
  });
  it('normalize 归一空格与大小写', () => {
    expect(normalize('  Qing TIAN ')).toBe('qing tian');
  });
});
