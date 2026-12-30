import { build } from 'esbuild';
import { createDecipheriv } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundlePath = path.join(process.env.TEMP ?? '/tmp', 'tingyu-worker-bundle.mjs');

// 最小可用 MP3：ID3 头 + MPEG 帧
function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = new Uint8Array(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = new Uint8Array(417 * 10);
  for (let i = 0; i < 10; i++) frames.set(frame, i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0); mp3.set(frames, header.length);
  return mp3;
}

const audioBytes = tinyMp3();
const catalog = [{ id: 'lib-1', title: '晴天', artist: '周杰伦', album: '叶惠美', source: 'library', key: 'audio/demo.mp3', lyrics: '[00:01.00]故事的小黄花' }];

const qqPlaylistJson = JSON.stringify({
  code: 0,
  cdlist: [{
    dissname: '我喜欢', song_count: 3,
    songlist: [
      { songmid: 'qq-song-1', songname: '晴天', singer: [{ name: '周杰伦' }], albumname: '叶惠美' },
      { songmid: 'qq-song-2', songname: '倔强', singer: [{ name: '五月天' }], albumname: '神的孩子都在跳舞' },
      { songmid: 'qq-song-3', songname: '海阔天空', singer: [{ name: 'Beyond' }], albumname: '乐与怒' },
    ],
  }],
});

const kuwoSearchRaw = "{'TOTAL':'2','abslist':[{'MUSICRID':'MUSIC_kw-1','SONGNAME':'晴天&nbsp;(Live)','ARTIST':'周杰伦 / 翻唱团','ALBUM':'现场'},{'MUSICRID':'MUSIC_kw-2','SONGNAME':'倔强','ARTIST':'五月天','ALBUM':''}]}";

/** 解开落雪 eapi 签名（params=<hex>），取出歌曲编号：同时验证垫片的 AES-128-ECB 签名正确 */
function eapiSongId(body: string) {
  const hex = body.slice('params='.length);
  try {
    const decipher = createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
    const raw = Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]).toString('utf8');
    return raw.match(/"ids":"\[(\d+)\]"/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** 解开落雪 eapi 签名，取出请求音质（level：exhigh=320k、standard=128k） */
function eapiLevel(body: string) {
  const hex = body.slice('params='.length);
  try {
    const decipher = createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
    const raw = Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]).toString('utf8');
    const text = raw.split('-36cd479b6b5-')[1] ?? '';
    return (JSON.parse(text) as { level?: string }).level ?? '';
  } catch {
    return '';
  }
}

/** 落雪后端请求计数：用于验证"同一首歌只取一次链" */
let lxBackendCalls = 0;

// 拦截 Worker 的全部出站请求
async function outbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === 'c.y.qq.com') return new Response(qqPlaylistJson, { headers: { 'content-type': 'application/json' } });
  if (url.host === 'search.kuwo.cn') return new Response(kuwoSearchRaw, { headers: { 'content-type': 'text/plain' } });
  if (url.host === 'api.injahow.cn') {
    // 555xxx 编号模拟 meting 有可用链接（302 + Location）；其余编号模拟版权限制（200 空响应）
    const id = url.searchParams.get('id') ?? '';
    if (id.startsWith('555')) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.mock.test/injahow.mp3' } });
    }
    return new Response('<html><head></head><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  }
  if (url.host === 'music.163.com' && url.pathname === '/api/song/lyric') return Response.json({ code: 200, lrc: { lyric: '[00:02.00]网易歌词行' } });
  if (url.host === 'music.163.com' && url.pathname.startsWith('/song/media/outer/url')) {
    const range = request.headers.get('range');
    return new Response(audioBytes.slice(0, 12), { status: range ? 206 : 200, headers: { 'content-type': 'audio/mpeg', ...(range ? { 'content-range': 'bytes 0-11/4180' } : {}) } });
  }
  if (url.host === 'interface3.music.163.com') {
    // 网易官方 eapi 接口（落雪 wy 线路之一）：解密签名取歌曲编号，
    // 编号 999999999 模拟"无可用链接"，987654 模拟"320k 无链、128k 有链"，其余返回直链
    lxBackendCalls += 1;
    const body = await request.text();
    const songId = eapiSongId(body);
    if (songId === '999999999') return Response.json({ data: [] });
    if (songId === '987654' && eapiLevel(body) === 'exhigh') return Response.json({ data: [] });
    return Response.json({ data: [{ url: 'https://cdn.mock.test/song.mp3', code: 200, br: 320000, size: audioBytes.length }] });
  }
  if (url.host === 'cdn.mock.test') {
    if (request.method === 'HEAD') return new Response(null, { headers: { 'content-type': 'audio/mpeg', 'content-length': String(audioBytes.length) } });
    const range = request.headers.get('range');
    return new Response(audioBytes.slice(0, range ? 12 : audioBytes.length), {
      status: range ? 206 : 200,
      headers: { 'content-type': 'audio/mpeg', ...(range ? { 'content-range': 'bytes 0-11/' + audioBytes.length } : {}) },
    });
  }
  if (url.host === 'antiserver.kuwo.cn') {
    const range = request.headers.get('range');
    return new Response(audioBytes.slice(0, range ? 12 : audioBytes.length), {
      status: range ? 206 : 200,
      headers: { 'content-type': 'audio/mpeg', ...(range ? { 'content-range': 'bytes 0-11/4180' } : {}) },
    });
  }
  if (url.host === 'm.kuwo.cn' && url.pathname === '/newh5/singles/songinfoandlrc') {
    return Response.json({ status: 200, data: { lrclist: [{ time: '2.5', lineLyric: '酷我歌词行' }] } });
  }
  if (url.host === 'api.i-meto.com') return new Response('[]', { status: 404 });
  return new Response('blocked', { status: 403 });
}

let mf: Miniflare;
let adminCookie = '';
let memberCookie = '';
let memberId = '';

beforeAll(async () => {
  await build({ entryPoints: [path.join(root, 'worker/index.ts')], bundle: true, format: 'esm', platform: 'neutral', outfile: bundlePath, logLevel: 'silent' });
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'tingyu',
      compatibilityDate: '2025-09-01',
      // 以源码形式内联打包结果：部分 workerd 版本用 scriptPath 加载 ESM 会启动失败
      script: readFileSync(bundlePath, 'utf8'),
      modules: true,
      bindings: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin-password-123', ALLOW_EXTERNAL_AUDIO: 'true' },
      d1Databases: { DB: 'tingyu' },
      r2Buckets: { MUSIC: 'music' },
      outboundService: outbound,
    }],
  }));
  const db = await mf.getD1Database('DB');
  for (const statement of readFileSync(path.join(root, 'migrations/0001_init.sql'), 'utf8').split(';').map(s => s.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  const r2 = await mf.getR2Bucket('MUSIC');
  await r2.put('catalog.json', JSON.stringify(catalog));
  await r2.put('audio/demo.mp3', audioBytes);
});

afterAll(async () => { await mf?.dispose(); });

const call = async (path: string, init?: RequestInit, cookie?: string) => {
  const response = await mf.dispatchFetch('https://tingyu.test' + path, {
    ...init,
    headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(init?.method && init.method !== 'GET' ? { origin: 'https://tingyu.test' } : {}), ...(init?.headers ?? {}) },
  });
  return response;
};
const json = async (response: Response) => (await response.json()) as Record<string, unknown>;
const cookieOf = (response: Response) => response.headers.get('set-cookie')?.split(';')[0] ?? '';
const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

describe('账号与管理员', () => {
  it('未登录访问个人接口返回 401', async () => {
    const response = await call('/api/favorites');
    expect(response.status).toBe(401);
    expect((await json(response)).error).toBe('请先登录');
  });
  it('初始化密钥错误时拒绝', async () => {
    const response = await call('/api/auth/bootstrap', post({ username: 'admin', password: 'wrong-password-1' }));
    expect(response.status).toBe(403);
  });
  it('初始化管理员并登录，重复初始化返回 409', async () => {
    const init = await call('/api/auth/bootstrap', post({ username: 'admin', password: 'admin-password-123' }));
    expect(init.status).toBe(200);
    const again = await call('/api/auth/bootstrap', post({ username: 'admin', password: 'admin-password-123' }));
    expect(again.status).toBe(409);
    const login = await call('/api/auth/login', post({ username: 'admin', password: 'admin-password-123' }));
    expect(login.status).toBe(200);
    adminCookie = cookieOf(login);
    expect(adminCookie).toMatch(/^session=[0-9a-f]{64}$/);
  });
  it('错误密码返回 401', async () => {
    const response = await call('/api/auth/login', post({ username: 'admin', password: 'wrong-password-1' }));
    expect(response.status).toBe(401);
  });
  it('管理员新增成员，成员无管理权限', async () => {
    const create = await call('/api/admin/users', post({ username: 'xiaoming', password: 'member-pass-123' }), adminCookie);
    expect(create.status).toBe(200);
    const memberLogin = await call('/api/auth/login', post({ username: 'xiaoming', password: 'member-pass-123' }));
    memberCookie = cookieOf(memberLogin);
    const forbidden = await call('/api/admin/users', undefined, memberCookie);
    expect(forbidden.status).toBe(403);
    const users = await (await call('/api/admin/users', undefined, adminCookie)).json() as { username: string; role: string; enabled: number }[];
    const member = users.find(row => row.username === 'xiaoming');
    expect(member?.role).toBe('member');
    memberId = users.find(row => row.username === 'xiaoming') ? (users.find(row => row.username === 'xiaoming') as { id: string }).id : '';
  });
  it('重置密码后旧密码失效', async () => {
    const reset = await call('/api/admin/users/' + memberId + '/reset-password', post({ password: 'member-pass-456' }), adminCookie);
    expect(reset.status).toBe(200);
    const oldLogin = await call('/api/auth/login', post({ username: 'xiaoming', password: 'member-pass-123' }));
    expect(oldLogin.status).toBe(401);
    const newLogin = await call('/api/auth/login', post({ username: 'xiaoming', password: 'member-pass-456' }));
    expect(newLogin.status).toBe(200);
    memberCookie = cookieOf(newLogin);
  });
  it('停用成员后无法登录', async () => {
    const disable = await call('/api/admin/users/' + memberId + '/disable', post({}), adminCookie);
    expect(disable.status).toBe(200);
    const login = await call('/api/auth/login', post({ username: 'xiaoming', password: 'member-pass-456' }));
    expect(login.status).toBe(401);
  });
});

describe('收藏与数据隔离', () => {
  it('收藏去重：同一首歌重复添加只保留一条', async () => {
    const track = { id: 'qq-song-1', title: '晴天', artist: '周杰伦', source: 'qq' };
    await call('/api/favorites', post({ track }), adminCookie);
    await call('/api/favorites', post({ track }), adminCookie);
    const favorites = await (await call('/api/favorites', undefined, adminCookie)).json() as unknown[];
    expect(favorites.length).toBe(1);
    expect((favorites[0] as { title: string }).title).toBe('晴天');
  });
  it('成员数据与管理员隔离', async () => {
    const favorites = await (await call('/api/favorites', undefined, adminCookie)).json() as unknown[];
    expect(favorites.length).toBeGreaterThan(0);
    // 成员已被停用，直接建一个新成员验证隔离
    await call('/api/admin/users', post({ username: 'xiaohong', password: 'member-pass-789' }), adminCookie);
    const login = await call('/api/auth/login', post({ username: 'xiaohong', password: 'member-pass-789' }));
    const other = cookieOf(login);
    const otherFavorites = await (await call('/api/favorites', undefined, other)).json() as unknown[];
    expect(otherFavorites.length).toBe(0);
  });
  it('删除收藏', async () => {
    await call('/api/favorites?key=' + encodeURIComponent('qq:qq-song-1'), { method: 'DELETE' }, adminCookie);
    const favorites = await (await call('/api/favorites', undefined, adminCookie)).json() as unknown[];
    expect(favorites.length).toBe(0);
  });
});

describe('搜索与播放', () => {
  it('少于两个字符返回提示', async () => {
    const response = await call('/api/search?q=%E6%99%B4', undefined, adminCookie);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toContain('至少输入两个字符');
  });
  it('在线搜索解析酷我非标准 JSON', async () => {
    const results = await (await call('/api/search?q=' + encodeURIComponent('翻唱团 现场版'), undefined, adminCookie)).json() as { title: string; source: string }[];
    expect(results[0].source).toBe('kuwo');
    expect(results.some(row => row.title.includes('晴天'))).toBe(true);
  });
  it('本地曲库编号匹配优先', async () => {
    const result = await json(await call('/api/playback/resolve', post({ track: { id: 'lib-1', title: '晴天', artist: '周杰伦', source: 'library' } }), adminCookie)) as { kind: string; matchType: string; url: string };
    expect(result.kind).toBe('library');
    expect(result.matchType).toBe('编号匹配');
    expect(result.url).toContain('kind=library');
  });
  it('QQ 歌曲通过歌名匹配在线来源，代理报告实际来源', async () => {
    const result = await json(await call('/api/playback/resolve', post({ track: { id: 'qq-song-2', title: '倔强', artist: '五月天', source: 'qq' } }), adminCookie)) as { kind: string; matchType: string; url: string };
    expect(result.kind).toBe('kuwo');
    expect(result.matchType).toBe('歌名匹配');
    const stream = await call(result.url, { headers: { range: 'bytes=0-11' } }, adminCookie);
    expect(stream.status).toBe(206);
    expect(stream.headers.get('x-tingyu-upstream')).toBe('kuwo');
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes[0]).toBe(0x49); // 'I'，ID3 头
    expect(bytes[1]).toBe(0x44); // 'D'
  });
  it('本地曲库音频支持 Range 请求', async () => {
    const stream = await call('/api/audio?kind=library&key=' + encodeURIComponent('audio/demo.mp3'), { headers: { range: 'bytes=0-9' } }, adminCookie);
    expect(stream.status).toBe(206);
    expect(stream.headers.get('content-range')).toBe('bytes 0-9/' + audioBytes.length);
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes.length).toBe(10);
    const full = await call('/api/audio?kind=library&key=' + encodeURIComponent('audio/demo.mp3'), undefined, adminCookie);
    expect(full.status).toBe(200);
    expect(new Uint8Array(await full.arrayBuffer()).length).toBe(audioBytes.length);
  });
  it('无可用来源时返回明确错误', async () => {
    const response = await call('/api/playback/resolve', post({ track: { id: 'none', title: '不存在的歌', artist: '无人演唱', source: 'qq' } }), adminCookie);
    expect(response.status).toBe(404);
    expect((await json(response)).error).toContain('没有可播放');
  });
  it('落雪取链命中：直链经字节验活后出流，Range 206 且报告来源', async () => {
    const resolved = await json(await call('/api/playback/resolve', post({ track: { id: '190072', title: '黄昏', artist: '周传雄', source: 'netease' } }), adminCookie)) as { url: string; kind: string; matchType: string };
    expect(resolved.kind).toBe('netease');
    expect(resolved.matchType).toBe('编号匹配');
    expect(resolved.url).toContain('kind=netease');
    expect(resolved.url).toContain('id=190072');
    expect(resolved.url).toContain('br=320');
    expect(resolved.url).toContain('provider=lx');
    const stream = await call(resolved.url, { headers: { range: 'bytes=0-11' } }, adminCookie);
    expect(stream.status).toBe(206);
    expect(stream.headers.get('x-tingyu-upstream')).toBe('lx');
    expect(stream.headers.get('x-tingyu-detail')).toContain('lx 320k hit');
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes[0]).toBe(0x49); // ID3 头
  });
  it('落雪失败时降级网易 outer 并做字节验活', async () => {
    const stream = await call('/api/audio?kind=netease&id=999999999&br=320&provider=lx&title=' + encodeURIComponent('黄昏') + '&artist=' + encodeURIComponent('周传雄'), { headers: { range: 'bytes=0-11' } }, adminCookie);
    expect(stream.status).toBe(206);
    expect(stream.headers.get('x-tingyu-upstream')).toBe('outer');
    expect(stream.headers.get('x-tingyu-detail')).toContain('fallback netease outer');
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes[0]).toBe(0x49);
  });
  it('取链归因接口报告落雪命中', async () => {
    const attribution = await json(await call('/api/audio/attribution?kind=netease&id=186016&br=320&provider=lx', undefined, adminCookie)) as { upstream: string; detail: string };
    expect(attribution.upstream).toBe('lx');
    expect(attribution.detail).toContain('落雪');
  });
  it('injahow 先出真链时代理报告 injahow 来源', async () => {
    const stream = await call('/api/audio?kind=netease&id=555000&br=320&provider=lx', { headers: { range: 'bytes=0-11' } }, adminCookie);
    expect(stream.status).toBe(206);
    expect(stream.headers.get('x-tingyu-upstream')).toBe('injahow');
    expect(stream.headers.get('x-tingyu-detail')).toContain('injahow hit');
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes[0]).toBe(0x49); // ID3 头
  });
  it('injahow 归因接口报告 injahow 来源', async () => {
    const attribution = await json(await call('/api/audio/attribution?kind=netease&id=555001&br=320&provider=lx', undefined, adminCookie)) as { upstream: string; detail: string };
    expect(attribution.upstream).toBe('injahow');
    expect(attribution.detail).toContain('injahow');
  });
  it('320k 无链时并行降级 128k，先拿到链就先出流', async () => {
    const startedAt = Date.now();
    const stream = await call('/api/audio?kind=netease&id=987654&br=320&provider=lx', { headers: { range: 'bytes=0-11' } }, adminCookie);
    const elapsed = Date.now() - startedAt;
    expect(stream.status).toBe(206);
    expect(stream.headers.get('x-tingyu-upstream')).toBe('lx');
    expect(stream.headers.get('x-tingyu-detail')).toContain('lx 128k hit');
    const bytes = new Uint8Array(await stream.arrayBuffer());
    expect(bytes[0]).toBe(0x49);
    // 320k 线路失败不拖住首播：优先窗内拿不到 320k 就用 128k
    expect(elapsed).toBeLessThan(4000);
  }, 20000);
  it('音频与归因接口并发时只取一次链', async () => {
    lxBackendCalls = 0;
    const audio = call('/api/audio?kind=netease&id=dedup-song&br=320&provider=lx', { headers: { range: 'bytes=0-11' } }, adminCookie);
    const attribution = call('/api/audio/attribution?kind=netease&id=dedup-song&br=320&provider=lx', undefined, adminCookie);
    const [stream, report] = await Promise.all([audio, attribution]);
    expect(stream.status).toBe(206);
    expect((await json(report) as { upstream: string }).upstream).toBe('lx');
    const concurrentCalls = lxBackendCalls;
    // 单独取一次链的基准（两条音质线路各一次后端请求）
    lxBackendCalls = 0;
    await call('/api/audio?kind=netease&id=solo-song&br=320&provider=lx', { headers: { range: 'bytes=0-11' } }, adminCookie);
    const soloCalls = lxBackendCalls;
    expect(soloCalls).toBeGreaterThan(0);
    // 两个接口共用同一次取链：并发请求不会把上游请求量翻倍
    expect(concurrentCalls).toBe(soloCalls);
  }, 20000);
  it('禁止路径穿越读取任意 R2 对象', async () => {
    const response = await call('/api/audio?kind=library&key=' + encodeURIComponent('../catalog.json'), undefined, adminCookie);
    expect(response.status).toBe(404);
  });
});

describe('歌词', () => {
  it('本地曲库歌词优先', async () => {
    const result = await json(await call('/api/lyrics?q=' + encodeURIComponent('晴天|周杰伦'), undefined, adminCookie)) as { lyrics: string | null; source: string };
    expect(result.source).toBe('本地曲库');
    expect(result.lyrics).toContain('故事的小黄花');
  });
  it('在线来源匹配歌词并转为 LRC 文本', async () => {
    const result = await json(await call('/api/lyrics?q=' + encodeURIComponent('倔强|五月天'), undefined, adminCookie)) as { lyrics: string | null; source: string };
    expect(result.source).toBe('酷我歌词');
    expect(result.lyrics).toContain('[00:02.50]酷我歌词行');
  });
  it('没有歌词时返回空并提示', async () => {
    const result = await json(await call('/api/lyrics?q=' + encodeURIComponent('不存在的歌|无人'), undefined, adminCookie)) as { lyrics: string | null };
    expect(result.lyrics).toBeNull();
  });
});

describe('QQ 歌单导入', () => {
  it('解析公开歌单返回标题与歌曲', async () => {
    const preview = await json(await call('/api/qq/playlist/resolve', post({ link: 'https://y.qq.com/n/ryqq/playlist/8796320061' }), adminCookie)) as { title: string; tracks: { title: string }[] };
    expect(preview.title).toBe('我喜欢');
    expect(preview.tracks.length).toBe(3);
  });
  it('无效链接被拒绝', async () => {
    const response = await call('/api/qq/playlist/resolve', post({ link: 'https://evil.com/playlist/1' }), adminCookie);
    expect(response.status).toBe(400);
  });
  it('导入收藏合并去重，重复导入结果一致', async () => {
    const first = await json(await call('/api/qq/playlist/import', post({ link: 'https://y.qq.com/n/ryqq/playlist/8796320061', target: 'favorites' }), adminCookie)) as { added: number; skipped: number };
    expect(first.added).toBe(3);
    const second = await json(await call('/api/qq/playlist/import', post({ link: 'https://y.qq.com/n/ryqq/playlist/8796320061', target: 'favorites' }), adminCookie)) as { added: number; skipped: number };
    expect(second.added).toBe(0);
    expect(second.skipped).toBe(3);
    const favorites = await (await call('/api/favorites', undefined, adminCookie)).json() as unknown[];
    expect(favorites.length).toBe(3);
  });
  it('文件导入：残留链接不会覆盖文件内容', async () => {
    const fileText = JSON.stringify([{ title: '文件歌A', artist: '文件歌手' }, { title: '文件歌B', artist: '文件歌手' }]);
    const result = await json(await call('/api/qq/playlist/import', post({ origin: 'file', link: 'https://y.qq.com/n/ryqq/playlist/8796320061', target: 'favorites', title: '导入的歌单', tracks: [{ title: '文件歌A', artist: '文件歌手', source: 'file' }, { title: '文件歌B', artist: '文件歌手', source: 'file' }] }), adminCookie)) as { added: number };
    expect(result.added).toBe(2);
    const favorites = await (await call('/api/favorites', undefined, adminCookie)).json() as { title: string }[];
    expect(favorites.some(row => row.title === '文件歌A')).toBe(true);
    void fileText;
  });
  it('服务端文件解析接口支持 CSV', async () => {
    const preview = await json(await call('/api/import/file', post({ text: '歌名,歌手\n"晴 天, 伴奏",周杰伦' }), adminCookie)) as { tracks: { title: string; artist: string }[] };
    expect(preview.tracks[0].title).toBe('晴 天, 伴奏');
    expect(preview.tracks[0].artist).toBe('周杰伦');
  });
  it('导入到歌单并保留 QQ 歌单名', async () => {
    const result = await json(await call('/api/qq/playlist/import', post({ link: 'https://y.qq.com/n/ryqq/playlist/8796320061', target: 'playlist' }), adminCookie)) as { added: number };
    expect(result.added).toBe(3);
    const lists = await (await call('/api/playlists', undefined, adminCookie)).json() as { id: string; title: string }[];
    expect(lists.some(row => row.title === '我喜欢')).toBe(true);
    const detail = await json(await call('/api/playlists/' + lists[0].id, undefined, adminCookie)) as { title: string; tracks: unknown[] };
    expect(detail.tracks.length).toBe(3);
  });
});

describe('歌单读写', () => {
  it('创建、添加歌曲、移除歌曲、删除歌单', async () => {
    const create = await call('/api/playlists', post({ title: '夜间驾驶' }), adminCookie);
    expect(create.status).toBe(200);
    const lists = await (await call('/api/playlists', undefined, adminCookie)).json() as { id: string; title: string }[];
    const mine = lists.find(row => row.title === '夜间驾驶');
    expect(mine).toBeTruthy();
    const add = await call('/api/playlists/' + mine!.id + '/tracks', post({ track: { id: 'qq-song-1', title: '晴天', artist: '周杰伦', source: 'qq' } }), adminCookie);
    expect(add.status).toBe(200);
    await call('/api/playlists/' + mine!.id + '/tracks', post({ track: { id: 'qq-song-1', title: '晴天', artist: '周杰伦', source: 'qq' } }), adminCookie);
    let detail = await json(await call('/api/playlists/' + mine!.id, undefined, adminCookie)) as { tracks: unknown[] };
    expect(detail.tracks.length).toBe(1);
    const remove = await call('/api/playlists/' + mine!.id + '/tracks?key=' + encodeURIComponent('qq:qq-song-1'), { method: 'DELETE' }, adminCookie);
    expect(remove.status).toBe(200);
    detail = await json(await call('/api/playlists/' + mine!.id, undefined, adminCookie)) as { tracks: unknown[] };
    expect(detail.tracks.length).toBe(0);
    const del = await call('/api/playlists/' + mine!.id, { method: 'DELETE' }, adminCookie);
    expect(del.status).toBe(200);
    const after = await call('/api/playlists/' + mine!.id, undefined, adminCookie);
    expect(after.status).toBe(404);
  });
  it('用户 A 不能读用户 B 的歌单', async () => {
    const lists = await (await call('/api/playlists', undefined, adminCookie)).json() as { id: string }[];
    await call('/api/admin/users', post({ username: 'xiaolan', password: 'member-pass-000' }), adminCookie);
    const login = await call('/api/auth/login', post({ username: 'xiaolan', password: 'member-pass-000' }));
    const otherCookie = cookieOf(login);
    const response = await call('/api/playlists/' + lists[0].id, undefined, otherCookie);
    expect(response.status).toBe(404);
  });
});

describe('登出', () => {
  it('登出后 Cookie 失效', async () => {
    const logout = await call('/api/auth/logout', post({}), adminCookie);
    expect(logout.status).toBe(200);
    const me = await call('/api/auth/me', undefined, adminCookie);
    expect(me.status).toBe(401);
  });
});
