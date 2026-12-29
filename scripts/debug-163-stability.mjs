// 网易歌词接口稳定性（备用来源）：连续 6 次
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
(async () => {
  // 网易「晴天」id=186016
  for (let i = 0; i < 6; i++) {
    const start = Date.now();
    try {
      const res = await fetch('https://music.163.com/api/song/lyric?id=186016&lv=1&kv=1&tv=-1', { headers: { referer: 'https://music.163.com/', 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
      const j = await res.json();
      console.log(`${Date.now() - start}ms status=${res.status} code=${j.code} lrc=${j.lrc && j.lrc.lyric ? j.lrc.lyric.length : null}`);
    } catch (e) { console.log(`${Date.now() - start}ms FAILED ${e.name}`); }
  }
})();
