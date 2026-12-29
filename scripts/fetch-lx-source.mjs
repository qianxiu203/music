// 通过代理环境变量重试下载（wrangler 提示本机配置了代理）
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const URL_ = 'https://raw.githubusercontent.com/pdone/lx-music-source/d078706ccc26956d9141044c6e5195ba8e833958/allinone/1.0.0.js';

async function tryFetch(label, init) {
  try {
    const res = await fetch(URL_, init);
    const buf = Buffer.from(await res.arrayBuffer());
    console.log(label, 'status=', res.status, 'bytes=', buf.length);
    return buf;
  } catch (e) { console.log(label, 'FAILED', e.cause?.code ?? e.message); return null; }
}

let buf = await tryFetch('直连', { signal: AbortSignal.timeout(20000) });
if (!buf) {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  console.log('proxy env =', proxy ?? '(无)');
  if (proxy) {
    const { ProxyAgent } = await import('undici');
    buf = await tryFetch('代理', { dispatcher: new ProxyAgent(proxy), signal: AbortSignal.timeout(20000) });
  }
}
if (!buf) { console.log('两种方式都失败'); process.exit(1); }
const hash = createHash('sha256').update(buf).digest('hex');
console.log('sha256=', hash);
if (buf.length === 55581 && hash.startsWith('6a967cc7')) {
  writeFileSync('scripts/lx-source-pdone-allinone-v1.0.0.js', buf);
  console.log('SAVED scripts/lx-source-pdone-allinone-v1.0.0.js');
} else {
  console.log('MISMATCH — 未保存');
}
