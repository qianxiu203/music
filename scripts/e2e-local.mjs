// 端到端验证脚本：直接调用本地 wrangler dev 的 HTTP 接口
const BASE = 'http://127.0.0.1:8787';
let adminCookie = '';

async function call(path, init = {}) {
  const headers = { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.method && init.method !== 'GET' ? { origin: BASE } : {}) };
  const res = await fetch(BASE + path, { ...init, headers });
  const setCookie = res.headers.get('set-cookie');
  return { res, body: await res.text(), setCookie };
}
const show = (name, value) => console.log(`== ${name} ==\n${value}\n`);

(async () => {
  // 1 初始化
  let { body } = await call('/api/auth/bootstrap', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin-local-123456' }) });
  show('1 初始化管理员', body);
  // 2 登录
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin-local-123456' }) });
  adminCookie = (login.setCookie ?? '').split(';')[0];
  show('2 登录', login.body.slice(0, 120) + ' cookie=' + adminCookie.slice(0, 20) + '…');

  // 3 搜索（本地曲库命中）
  let r = await call('/api/search?q=' + encodeURIComponent('测试'), { cookie: adminCookie });
  show('3 搜索本地曲库', r.body.slice(0, 300));

  // 4 搜索在线（真实上游）
  r = await call('/api/search?q=' + encodeURIComponent('晴天'), { cookie: adminCookie });
  const found = JSON.parse(r.body);
  show('4 搜索在线(晴天)', `count=${found.length} first=${found[0] && found[0].title} / ${found[0] && found[0].artist} / ${found[0] && found[0].source}`);

  // 5 本地曲库播放解析
  r = await call('/api/playback/resolve', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ track: { id: 'seed-1', title: '本地测试曲', artist: '听屿曲库', source: 'library' } }) });
  show('5 本地曲库播放解析', r.body);

  // 6 在线播放解析（QQ 歌曲 → 歌名匹配）
  r = await call('/api/playback/resolve', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ track: { id: 'qq-x', title: '晴天', artist: '周杰伦', source: 'qq' } }) });
  const resolved = JSON.parse(r.body);
  show('6 在线播放解析', r.body);

  // 7 在线音频代理 Range
  if (resolved.url) {
    const audio = await fetch(BASE + resolved.url, { headers: { cookie: adminCookie, range: 'bytes=0-11' } });
    const bytes = new Uint8Array(await audio.arrayBuffer());
    show('7 在线音频代理', `status=${audio.status} upstream=${audio.headers.get('x-tingyu-upstream')} bytes=${bytes.length} head=${JSON.stringify(String.fromCharCode(...bytes.slice(0, 4)))}`);
  }

  // 8 本地曲库音频 Range
  const libAudio = await fetch(BASE + '/api/audio?kind=library&key=' + encodeURIComponent('audio/seed-audio.mp3'), { headers: { cookie: adminCookie, range: 'bytes=0-9' } });
  const libBytes = new Uint8Array(await libAudio.arrayBuffer());
  show('8 本地曲库音频Range', `status=${libAudio.status} range=${libAudio.headers.get('content-range')} bytes=${libBytes.length}`);

  // 9 QQ 歌单解析（真实链接）
  r = await call('/api/qq/playlist/resolve', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ link: 'https://y.qq.com/n/ryqq/playlist/8796320061' }) });
  const qq = JSON.parse(r.body);
  show('9 QQ歌单8796320061', qq.error ? 'ERROR: ' + qq.error : `title=${qq.title} count=${qq.tracks.length} first=${qq.tracks[0] && qq.tracks[0].title} / ${qq.tracks[0] && qq.tracks[0].artist}`);

  // 10 歌词（本地曲库）
  r = await call('/api/lyrics?q=' + encodeURIComponent('本地测试曲|听屿曲库'), { cookie: adminCookie });
  show('10 歌词(本地)', r.body.slice(0, 160));

  // 11 歌词（在线）
  r = await call('/api/lyrics?q=' + encodeURIComponent('晴天|周杰伦'), { cookie: adminCookie });
  const lrc = JSON.parse(r.body);
  show('11 歌词(在线)', `source=${lrc.source} len=${lrc.lyrics && lrc.lyrics.length} head=${lrc.lyrics && lrc.lyrics.slice(0, 60).replace(/\n/g, '|')}`);

  // 12 QQ 导入到收藏（真实歌单前 5 首）→ 用 resolve 结果模拟，控制数据量
  if (qq.tracks) {
    const slice = qq.tracks.slice(0, 5);
    r = await call('/api/qq/playlist/import', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ target: 'favorites', title: qq.title, tracks: slice }) });
    show('12 QQ导入收藏(5首)', r.body);
    r = await call('/api/qq/playlist/import', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ target: 'favorites', title: qq.title, tracks: slice }) });
    show('12b 重复导入(应全部跳过)', r.body);
  }

  // 13 收藏列表与去重确认
  r = await call('/api/favorites', { cookie: adminCookie });
  const favs = JSON.parse(r.body);
  show('13 收藏列表', `count=${favs.length} titles=${favs.map(t => t.title).join('、')}`);

  // 14 歌单创建+导入
  r = await call('/api/playlists', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ title: '端到端验证歌单' }) });
  show('14 创建歌单', r.body);
  r = await call('/api/playlists', { cookie: adminCookie });
  const lists = JSON.parse(r.body);
  const mine = lists[0];
  if (mine) {
    r = await call('/api/playlists/' + mine.id + '/tracks', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ track: favs[0] }) });
    r = await call('/api/playlists/' + mine.id, { cookie: adminCookie });
    show('14b 歌单详情', r.body.slice(0, 200));
  }

  // 15 文件导入：CSV + 残留链接保护
  r = await call('/api/import/file', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ text: '歌名,歌手\n"文件歌A, 特别版",文件歌手\n' }) });
  show('15 文件CSV解析', r.body);
  const parsed = JSON.parse(r.body);
  if (parsed.tracks) {
    r = await call('/api/qq/playlist/import', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ origin: 'file', link: 'https://y.qq.com/n/ryqq/playlist/8796320061', target: 'playlist', title: '文件导入', tracks: parsed.tracks }) });
    show('15b 文件导入(带残留链接)', r.body);
  }

  // 16 成员管理与隔离
  r = await call('/api/admin/users', { method: 'POST', cookie: adminCookie, body: JSON.stringify({ username: 'member1', password: 'member-pass-123456' }) });
  show('16 新增成员', r.body);
  const mLogin = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'member1', password: 'member-pass-123456' }) });
  const mCookie = (mLogin.setCookie ?? '').split(';')[0];
  r = await call('/api/favorites', { cookie: mCookie });
  show('16b 成员收藏(应为空)', r.body);
  r = await call('/api/admin/users', { cookie: mCookie });
  show('16c 成员访问管理接口(应403)', r.body);

  console.log('E2E DONE');
})().catch(e => { console.error('E2E FAILED:', e); process.exit(1); });
