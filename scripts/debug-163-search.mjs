// 网易详情接口能否用歌名+歌手搜出 id（绕过 -462 的路径探索）
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
(async () => {
  // 1. 网易云官方 h5 搜索接口（m.music.163.com）
  const tests = [
    ['m.music.163 search', 'https://m.music.163.com/api/search/get/web?s=' + encodeURIComponent('晴天 周杰伦') + '&type=1&offset=0&limit=8'],
    ['music.163 search/get', 'https://music.163.com/api/search/get?s=' + encodeURIComponent('晴天 周杰伦') + '&type=1&offset=0&limit=8'],
    ['cloudsearch', 'https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent('晴天 周杰伦') + '&type=1&offset=0&limit=8'],
  ];
  for (const [name, url] of tests) {
    try {
      const r = await fetch(url, { headers: { referer: 'https://music.163.com/', 'user-agent': UA, cookie: 'os=pc' }, signal: AbortSignal.timeout(8000) });
      const j = await r.json().catch(() => null);
      const songs = j && (j.result && j.result.songs || j.songs);
      console.log(`${name}: code=${j && j.code} songs=${songs && songs.length} first=${songs && songs[0] && songs[0].name + '/' + songs[0].id}`);
    } catch (e) { console.log(`${name}: FAILED ${e.name}`); }
  }
})();
