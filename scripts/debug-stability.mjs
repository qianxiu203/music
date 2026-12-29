// 测酷我搜索上游稳定性：连续 6 次请求，记录失败模式
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
(async () => {
  for (let i = 0; i < 6; i++) {
    const start = Date.now();
    try {
      const res = await fetch('https://search.kuwo.cn/r.s?all=' + encodeURIComponent('晴天 周杰伦') + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=20&rformat=json&encoding=utf8&vipver=1', { headers: { 'user-agent': UA, referer: 'https://www.kuwo.cn/' }, signal: AbortSignal.timeout(3500) });
      const text = await res.text();
      const hasList = text.includes('abslist');
      console.log(`#${i + 1} ${Date.now() - start}ms status=${res.status} len=${text.length} abslist=${hasList} head=${text.slice(0, 60).replace(/\s+/g, ' ')}`);
    } catch (e) {
      console.log(`#${i + 1} ${Date.now() - start}ms FAILED ${e.name}: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, 300));
  }
})();
