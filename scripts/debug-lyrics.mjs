// 排查歌词接口：直接打本地接口看返回
const BASE = 'http://127.0.0.1:8787';
(async () => {
  const login = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ username: 'admin', password: 'admin-local-123456' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  for (let i = 0; i < 3; i++) {
    const r = await fetch(BASE + '/api/lyrics?q=' + encodeURIComponent('晴天|周杰伦'), { headers: { cookie } });
    const j = await r.json();
    console.log(`第${i + 1}次: source=${j.source} len=${j.lyrics ? j.lyrics.length : null} head=${j.lyrics && j.lyrics.slice(0, 50).replace(/\n/g, '|')}`);
  }
})();
