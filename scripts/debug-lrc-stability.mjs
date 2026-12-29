// 排查 m.kuwo.cn 歌词接口稳定性：连续 6 次
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
(async () => {
  for (const rid of ['228908', '228908', '228908', '228908', '228908', '228908']) {
    const start = Date.now();
    try {
      const res = await fetch('https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=' + rid, { headers: { referer: 'https://m.kuwo.cn/', 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
      const j = await res.json().catch(() => null);
      const lrc = j && j.data && j.data.lrclist;
      console.log(`${Date.now() - start}ms status=${res.status} lines=${lrc && lrc.length} status_field=${j && j.status} msg=${j && j.msg}`);
    } catch (e) { console.log(`${Date.now() - start}ms FAILED ${e.name}`); }
  }
})();
