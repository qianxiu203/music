// 落雪取链实机验证脚本：对指定歌曲跑完整链路（搜索 → 播放解析 → 取链 → Range 出流），
// 报告实际取链来源（落雪命中 / 网易 outer 兜底 / 平台直链）、HTTP 状态与耗时。
// 用法：node scripts/verify-lx.mjs [baseUrl]
const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const USERNAME = process.env.ADMIN_USERNAME ?? 'admin';
const PASSWORD = process.env.ADMIN_PASSWORD ?? 'admin-local-verify-2026';

let cookie = '';

async function call(path, init = {}) {
  const headers = {
    ...(init.body ? { 'content-type': 'application/json' } : {}),
    ...(cookie ? { cookie } : {}),
    ...(init.method && init.method !== 'GET' ? { origin: BASE } : {}),
    ...(init.headers ?? {}),
  };
  const response = await fetch(BASE + path, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return response;
}

const magic = (bytes) => {
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'MP3/ID3';
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'MP3';
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'M4A';
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'FLAC';
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'OGG';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'WAV';
  return '未知(' + [...bytes.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ') + ')';
};

async function play(track, label) {
  const started = Date.now();
  const resolved = await call('/api/playback/resolve', { method: 'POST', body: JSON.stringify({ track }) });
  const resolvedMs = Date.now() - started;
  if (!resolved.ok) {
    console.log(`\n== ${label} == 播放解析失败 ${resolved.status}：${await resolved.text()}`);
    return { label, ok: false, upstream: 'none', detail: '解析失败' };
  }
  const payload = await resolved.json();
  console.log(`\n== ${label} ==`);
  console.log(`解析：kind=${payload.kind} 匹配=${payload.matchType} ${resolvedMs}ms`);
  console.log(`地址：${payload.url}`);

  const streamStarted = Date.now();
  const audio = await call(payload.url, { headers: { range: 'bytes=0-11' } });
  const streamMs = Date.now() - streamStarted;
  const bytes = new Uint8Array(await audio.arrayBuffer());
  const upstream = audio.headers.get('x-tingyu-upstream') ?? '';
  const detail = audio.headers.get('x-tingyu-detail') ?? '';
  console.log(`出流：HTTP ${audio.status} range=${audio.headers.get('content-range') ?? '-'} type=${audio.headers.get('content-type')} 字节=${bytes.length} 头部=${magic(bytes)} ${streamMs}ms`);
  console.log(`归因：${upstream || '-'} | ${detail}`);

  const attribution = await call('/api/audio/attribution?' + new URL(payload.url, BASE).search.slice(1));
  const attributionPayload = await attribution.json();
  console.log(`归因接口：${JSON.stringify(attributionPayload)}`);

  return {
    label, ok: audio.status === 206 || audio.status === 200, status: audio.status,
    upstream: upstream || attributionPayload.upstream || 'none',
    detail: detail || attributionPayload.detail || '',
    magic: magic(bytes), resolvedMs, streamMs,
  };
}

(async () => {
  await call('/api/auth/bootstrap', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: PASSWORD }) });
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: USERNAME, password: PASSWORD }) });
  if (!login.ok) throw new Error('登录失败：' + (await login.text()));
  console.log('登录成功');

  const results = [];
  const tried = new Set();
  const CANDIDATES = Number(process.env.CANDIDATES ?? 3);

  // 1) 手动搜索：黄昏 / 晴天，逐条尝试前 N 个候选
  for (const query of ['黄昏', '晴天']) {
    const started = Date.now();
    const search = await call('/api/search?q=' + encodeURIComponent(query));
    const found = await search.json();
    const ms = Date.now() - started;
    console.log(`\n### 搜索「${query}」 ${ms}ms 来源=${Array.isArray(found) ? found.map((row) => row.source).join(',') : found.error}`);
    if (Array.isArray(found)) {
      for (const row of found.slice(0, 5)) console.log(`   ${row.source} ${row.id} ${row.title} / ${row.artist}`);
      for (const row of found.filter((item) => item.source === 'netease' || item.source === 'kuwo').slice(0, CANDIDATES)) {
        const key = row.source + ':' + row.id;
        if (tried.has(key)) continue;
        tried.add(key);
        results.push(await play(row, `搜索「${query}」→ ${row.title} / ${row.artist} [${row.source} ${row.id}]`));
      }
    }
  }

  // 2) 已知网易编号直取
  results.push(await play({ id: '190072', title: '黄昏', artist: '周传雄', source: 'netease' }, '网易编号 190072（黄昏 / 周传雄）'));
  results.push(await play({ id: '186016', title: '晴天', artist: '周杰伦', source: 'netease' }, '网易编号 186016（晴天 / 周杰伦）'));

  console.log('\n=== 汇总 ===');
  for (const row of results) {
    if (!row.ok) { console.log(`${row.label}：失败（无可用直链）`); continue; }
    console.log(`${row.label}：HTTP ${row.status} 来源=${row.upstream} 头部=${row.magic} 解析 ${row.resolvedMs}ms 出流 ${row.streamMs}ms | ${row.detail}`);
  }
  const lx = results.filter((row) => row.upstream === 'lx').length;
  const outer = results.filter((row) => row.upstream === 'outer').length;
  const failed = results.filter((row) => !row.ok).length;
  const times = results.filter((row) => row.ok).map((row) => row.streamMs);
  console.log(`总尝试 ${results.length} 次：落雪命中 ${lx} 次，网易 outer 兜底 ${outer} 次，其它/失败 ${failed} 次`);
  if (times.length) {
    const sum = times.reduce((a, b) => a + b, 0);
    console.log(`成功取链耗时：平均 ${Math.round(sum / times.length)}ms，最快 ${Math.min(...times)}ms，最慢 ${Math.max(...times)}ms`);
  }
})();
