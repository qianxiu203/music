// 听屿浏览器交互验证：CDP 驱动真实 Edge，走 登录→搜索→播放→歌词→收藏→歌单→手机布局
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import WebSocket from 'ws';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9223;
const BASE = 'http://127.0.0.1:8787';
const OUT = 'C:\\Users\\宝龙小~1\\AppData\\Local\\Temp\\tingyu-shots';
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (msg.id && this.pending.has(msg.id)) { const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result); }
      else if (msg.method) for (const h of this.handlers) h(msg);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(handler) { this.handlers.push(handler); }
}

async function evalJs(pageSend, expression, awaitPromise = true) {
  const result = await pageSend('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (result.exceptionDetails) throw new Error('页面 JS 异常: ' + JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
  return result.result?.value;
}

const setInput = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return 'MISSING ' + ${JSON.stringify(selector)};
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return 'OK';
})()`;

async function shot(pageSend, name) {
  const data = await pageSend('Page.captureScreenshot', { format: 'png' });
  writeFileSync(OUT + '\\' + name + '.png', Buffer.from(data.data, 'base64'));
  console.log('shot:', name);
}

const waitFor = (js, desc, timeoutMs = 15000) => `(async () => {
  const start = Date.now();
  while (Date.now() - start < ${timeoutMs}) {
    if (${js}) return 'OK';
    await new Promise(r => setTimeout(r, 200));
  }
  return 'TIMEOUT waiting: ${desc}';
})()`;

(async () => {
  const edge = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + OUT + '\\profile', '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });
  await sleep(2500);

  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise(r => ws.once('open', r));
  const browser = new Cdp(ws);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  // pageSend：在 attached session 上发命令
  const pageSend = async (method, params = {}) => {
    const id = ++browser.id;
    return new Promise((resolve, reject) => {
      browser.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  };

  const errors = [];
  pageSend('Runtime.enable').catch(() => {});
  browser.on(msg => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(JSON.stringify(msg.params.args));
  });
  await pageSend('Page.enable');

  // ===== 1. 登录页 =====
  await pageSend('Page.navigate', { url: BASE });
  await sleep(2500);
  console.log('login-page visible:', await evalJs(pageSend, `document.querySelector('.login-card h1')?.textContent ?? 'MISSING'`, false));
  await pageSend('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await shot(pageSend, '01-login-desktop');

  // ===== 2. 登录 =====
  console.log('fill user:', await evalJs(pageSend, setInput('.login-form label:nth-of-type(1) input', 'admin')));
  console.log('fill pass:', await evalJs(pageSend, setInput('.login-form label:nth-of-type(2) input', 'admin-local-123456')));
  console.log('click login:', await evalJs(pageSend, `document.querySelector('.login-form button.primary').click(); 'OK'`, false));
  console.log('wait app:', await evalJs(pageSend, waitFor(`document.querySelector('.app-shell') && document.querySelector('.hero h1')`, '应用主页', 15000)));
  await sleep(1200);
  await shot(pageSend, '02-home-desktop');

  // ===== 3. 搜索晴天 =====
  console.log('fill search:', await evalJs(pageSend, setInput('.search-box input', '晴天 周杰伦')));
  console.log('submit:', await evalJs(pageSend, `document.querySelector('.search-box button.primary').click(); 'OK'`, false));
  console.log('wait results:', await evalJs(pageSend, waitFor(`document.querySelectorAll('.track-row').length > 0`, '搜索结果', 15000)));
  const resultInfo = await evalJs(pageSend, `({ rows: document.querySelectorAll('.track-row').length, first: document.querySelector('.track-row .track-copy b')?.textContent, toast: document.querySelector('.toast')?.textContent })`);
  console.log('results:', JSON.stringify(resultInfo));
  await sleep(800);
  await shot(pageSend, '03-search-results');

  // ===== 4. 点第一首播放 =====
  console.log('play:', await evalJs(pageSend, `document.querySelector('.track-row .track-main').click(); 'OK'`, false));
  console.log('wait player:', await evalJs(pageSend, waitFor(`document.querySelector('.source-badge') && !document.querySelector('.source-badge').textContent.includes('待播放')`, '播放器状态', 20000)));
  await sleep(4500);
  const playerInfo = await evalJs(pageSend, `({
    badge: document.querySelector('.source-badge')?.textContent,
    toast: document.querySelector('.toast')?.textContent ?? null,
    time: document.querySelector('.player-progress .time')?.textContent,
    playing: !!document.querySelector('.player-play')?.textContent.includes('⏸'),
    song: document.querySelector('.player-song b')?.textContent
  })`);
  console.log('player:', JSON.stringify(playerInfo));
  await shot(pageSend, '04-playing');

  // ===== 4b. toast 应自动消失 =====
  await sleep(5200);
  console.log('toast gone:', await evalJs(pageSend, `document.querySelector('.toast') === null ? 'OK' : 'STILL VISIBLE'`, false));

  // ===== 5. 进度条状态 =====
  const progress = await evalJs(pageSend, `({ duration: document.querySelector('.player-progress input')?.max, value: document.querySelector('.player-progress input')?.value })`);
  console.log('progress:', JSON.stringify(progress));

  // ===== 6. 歌词面板 =====
  console.log('open lyrics:', await evalJs(pageSend, `document.querySelector('.lyrics-button')?.click(); 'OK'`, false));
  await sleep(1200);
  const lyricsInfo = await evalJs(pageSend, `({ open: !!document.querySelector('.lyrics-modal'), first: document.querySelector('.lyrics-body p')?.textContent, count: document.querySelectorAll('.lyrics-body p').length, source: document.querySelector('.lyrics-modal .eyebrow')?.textContent })`);
  console.log('lyrics:', JSON.stringify(lyricsInfo));
  await shot(pageSend, '05-lyrics-panel');
  console.log('close lyrics:', await evalJs(pageSend, `document.querySelector('.lyrics-modal .modal-close').click(); 'OK'`, false));

  // ===== 7. 收藏 =====
  console.log('fav:', await evalJs(pageSend, `document.querySelector('.track-row .heart').click(); 'OK'`, false));
  await sleep(1200);
  const favInfo = await evalJs(pageSend, `({ heart: document.querySelector('.track-row .heart')?.textContent, toast: document.querySelector('.toast')?.textContent })`);
  console.log('favorite:', JSON.stringify(favInfo));

  // ===== 8. 上一首/下一首 =====
  console.log('next:', await evalJs(pageSend, `document.querySelector('.player-skip[title="下一首"]').click(); 'OK'`, false));
  await sleep(2000);
  const nextInfo = await evalJs(pageSend, `({ song: document.querySelector('.player-song b')?.textContent, badge: document.querySelector('.source-badge')?.textContent })`);
  console.log('next track:', JSON.stringify(nextInfo));

  // ===== 9. 我的歌单 =====
  console.log('goto playlists:', await evalJs(pageSend, `[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('我的歌单')).click(); 'OK'`, false));
  await sleep(1000);
  console.log('create playlist:', await evalJs(pageSend, setInput('.playlist-create input', '浏览器验证歌单')));
  console.log('submit create:', await evalJs(pageSend, `document.querySelector('.playlist-create button').click(); 'OK'`, false));
  await sleep(1200);
  const plInfo = await evalJs(pageSend, `({ cards: [...document.querySelectorAll('.playlist-card b')].map(b => b.textContent) })`);
  console.log('playlists:', JSON.stringify(plInfo));
  await shot(pageSend, '06-playlists');

  // ===== 10. QQ 导入面板 =====
  console.log('fill qq link:', await evalJs(pageSend, setInput('.import-form input', 'https://y.qq.com/n/ryqq/playlist/8796320061')));
  console.log('read playlist:', await evalJs(pageSend, `document.querySelector('.import-form button.secondary').click(); 'OK'`, false));
  console.log('wait preview:', await evalJs(pageSend, waitFor(`document.querySelector('.preview-modal h2')`, 'QQ 预览弹窗', 20000)));
  const prevInfo = await evalJs(pageSend, `({ title: document.querySelector('.preview-modal h2')?.textContent, count: document.querySelector('.preview-modal .muted')?.textContent, listed: document.querySelectorAll('.preview-list > div').length })`);
  console.log('preview:', JSON.stringify(prevInfo));
  await shot(pageSend, '07-qq-preview');
  console.log('close preview:', await evalJs(pageSend, `document.querySelector('.preview-modal .modal-close').click(); 'OK'`, false));

  // ===== 11. 手机布局 =====
  await pageSend('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  console.log('goto search mobile:', await evalJs(pageSend, `[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('发现音乐')).click(); 'OK'`, false));
  await sleep(1000);
  await shot(pageSend, '08-home-mobile');
  const mobileOverflow = await evalJs(pageSend, `({ hScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth, playerVisible: !!document.querySelector('.player') })`);
  console.log('mobile check:', JSON.stringify(mobileOverflow));
  // 手机上点播放
  console.log('mobile play:', await evalJs(pageSend, `document.querySelector('.track-row .track-main').click(); 'OK'`, false));
  await sleep(2500);
  const mobilePlayer = await evalJs(pageSend, `({ song: document.querySelector('.player-song b')?.textContent, badge: document.querySelector('.source-badge')?.textContent, time: document.querySelector('.player-progress .time')?.textContent })`);
  console.log('mobile player:', JSON.stringify(mobilePlayer));
  await shot(pageSend, '09-mobile-playing');

  console.log('console errors:', errors.length ? errors.slice(0, 5) : '无');
  edge.kill();
  process.exit(0);
})().catch(e => { console.error('BROWSER VERIFY FAILED:', e.message); process.exit(1); });
