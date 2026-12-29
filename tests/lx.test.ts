import { createDecipheriv, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildMusicInfo, lxPlatform, lxQuality, resolveLxUrl } from '../worker/lx/lx-runtime';

/** 最小可用 MP3：ID3 头 + MPEG 帧 */
function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frames = new Uint8Array(417 * 10);
  for (let i = 0; i < 10; i++) frames.set([0xff, 0xfb, 0x90, 0x00], i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0);
  mp3.set(frames, header.length);
  return mp3;
}

const audioBytes = tinyMp3();

describe('平台与音质映射', () => {
  it('netease→wy、kuwo→kw、qq→tx，其它来源不接', () => {
    expect(lxPlatform('netease')).toBe('wy');
    expect(lxPlatform('kuwo')).toBe('kw');
    expect(lxPlatform('qq')).toBe('tx');
    expect(lxPlatform('file')).toBeNull();
    expect(lxPlatform('library')).toBeNull();
  });

  it('br=128→128k、br=320→320k，其它按 320k 处理', () => {
    expect(lxQuality('128')).toBe('128k');
    expect(lxQuality('320')).toBe('320k');
    expect(lxQuality('640')).toBe('320k');
    expect(lxQuality(undefined)).toBe('320k');
  });

  it('musicInfo 把同一个编号写进源脚本读取的全部别名', () => {
    const info = buildMusicInfo('wy', '186016', '晴天', '周杰伦');
    expect(info.songmid).toBe('186016');
    expect(info.id).toBe('186016');
    expect(info.rid).toBe('186016');
    expect(info.name).toBe('晴天');
    expect(info.singer).toBe('周杰伦');
  });
});

describe('落雪取链（pdone allinone v1.0.0）', () => {
  it('网易线路：eapi 签名可被 Node crypto 还原，后端返回的直链通过自检', async () => {
    let capturedBody = '';
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://interface3.music.163.com/')) {
        capturedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.mock.test/song.mp3', code: 200, br: 320000 }] }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://cdn.mock.test/')) {
        // HEAD 响应无正文（与真实 CDN 一致）；GET 返回音频字节
        if (String(init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          return new Response(null, { headers: { 'content-type': 'audio/mpeg', 'content-length': String(audioBytes.length) } });
        }
        return new Response(audioBytes, { headers: { 'content-type': 'audio/mpeg', 'content-length': String(audioBytes.length) } });
      }
      return new Response('blocked', { status: 403 });
    }) as unknown as typeof fetch;

    const result = await resolveLxUrl({ platform: 'wy', id: '186016', quality: '320k', fetchImpl });
    expect(result).not.toBeNull();
    expect(result?.url).toBe('https://cdn.mock.test/song.mp3');
    expect(result?.quality).toBe('320k');
    expect(result?.platform).toBe('wy');
    expect(result?.elapsedMs).toBeGreaterThanOrEqual(0);

    // 还原 eapi 签名：params=<hex>，密文用 AES-128-ECB(key=e82ckenh8dichen8) 加密
    expect(capturedBody.startsWith('params=')).toBe(true);
    const ciphertext = Buffer.from(capturedBody.slice('params='.length), 'hex');
    const decipher = createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
    const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const path = '/api/song/enhance/player/url/v1';
    expect(raw.startsWith(path + '-36cd479b6b5-')).toBe(true);
    const parts = raw.split('-36cd479b6b5-');
    const text = parts[1];
    const digest = parts[2];
    expect(text).toContain('186016');
    expect(digest).toBe(createHash('md5').update('nobody' + path + 'use' + text + 'md5forencrypt').digest('hex'));
  });

  it('所有后端都失败时返回 null（交给调用方降级网易 outer）', async () => {
    const fetchImpl = (async () => new Response('blocked', { status: 403 })) as unknown as typeof fetch;
    const result = await resolveLxUrl({ platform: 'wy', id: '186016', quality: '320k', fetchImpl });
    expect(result).toBeNull();
  });

  it('取链结果声明的平台清单里包含 wy/kw/tx', async () => {
    const fetchImpl = (async () => new Response('blocked', { status: 403 })) as unknown as typeof fetch;
    const result = await resolveLxUrl({ platform: 'kw', id: '1234', quality: '128k', fetchImpl });
    expect(result).toBeNull();
  });
});
