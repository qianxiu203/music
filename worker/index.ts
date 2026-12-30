import { clearCookie, currentUser, equal, hash, signIn, signOut, validPassword, validUsername } from './auth';
import { CHAIN_BUDGET_MS } from './chain';
import { qqId, qqPlaylist, search, searchAll } from './catalog';
import { audioAttribution, externalEnabled, injahowEnabled, library, lxEnabled, resolveLyrics, resolvePlayback, streamAudio, streamOnlineAudio, type MediaEnv } from './media';
import { normalize, trackKey, type LyricsResult, type PlaybackResult, type Track, type User } from '../src/types';
import { parseImportFile } from '../src/import';

type Env = MediaEnv & { DB: D1Database; ASSETS: Fetcher; ADMIN_USERNAME?: string; ADMIN_PASSWORD?: string };
const json = (body: unknown, status = 200, headers?: HeadersInit) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const error = (message: string, status = 400) => json({ error: message }, status);
const ok = () => json({ ok: true });

function trackFrom(value: unknown): Track | null {
  const row = value as Partial<Track> | null;
  if (!row || typeof row.title !== 'string' || !row.title.trim() || typeof row.artist !== 'string') return null;
  const title = row.title.trim().slice(0, 250);
  const artist = row.artist.trim().slice(0, 250);
  const source = row.source && ['qq', 'kuwo', 'netease', 'library', 'file'].includes(row.source) ? row.source : 'file';
  const id = source === 'file' ? JSON.stringify([normalize(title), normalize(artist)]) : row.id;
  if (typeof id !== 'string' || !id || id.length > 600) return null;
  return { id, title, artist, source, album: typeof row.album === 'string' ? row.album.slice(0, 250) : undefined };
}

const IMPORT_TRACK_LIMIT = 3000;
const BATCH_CHUNK = 50;

/** 音质参数：br=128 → 落雪 128k、br=320 → 落雪 320k（默认 320k） */
const audioQuality = (url: URL) => url.searchParams.get('br') === '128' ? '128' : '320';

/** 取链方式：默认走落雪（provider=direct 或落雪关闭时走平台直链） */
const audioProvider = (url: URL, env: Env) => url.searchParams.get('provider') === 'direct' || !lxEnabled(env) ? 'direct' : 'lx';

/**
 * 本次取链的总预算上限（毫秒）：前端重试时会传更小的预算，让失败快速结束而不是长时间死等。
 * 与归因接口必须取同一个值，否则两个接口的取链键不同、不会共用同一次上游取链。
 * budget 只是不可信的上限输入：服务端硬上限始终是 CHAIN_BUDGET_MS，客户端不能把 Worker 的预算撑大。
 */
const audioBudget = (url: URL) => {
  const raw = Number(url.searchParams.get('budget'));
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(2000, Math.min(CHAIN_BUDGET_MS, Math.round(raw)));
};

/** 播放解析时的在线搜索预算（毫秒）：解析只做必要匹配，不让点击等在搜索上 */
const RESOLVE_SEARCH_MS = 2500;

/** 重试标记：前端重试时换一个 t，服务端按新标记重新取链而不是复用旧链 */
const audioNonce = (url: URL) => url.searchParams.get('t') ?? '';

/**
 * 取链的结构化日志：只放行 [chain] 前缀的行（命中来源、各腿耗时、失败分类），
 * 不记录直链；落雪垫片自己的日志保持原样，不在这里重复输出。
 */
const chainLog = (message: string, ...rest: unknown[]) => {
  if (!message.startsWith('[chain]')) return;
  console.log(message, ...rest);
};

async function runChunked(db: D1Database, statements: D1PreparedStatement[]) {
  let changes = 0;
  for (let index = 0; index < statements.length; index += BATCH_CHUNK) {
    const results = await db.batch(statements.slice(index, index + BATCH_CHUNK));
    changes += results.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  }
  return changes;
}

async function api(request: Request, env: Env, url: URL): Promise<Response> {
  const db = env.DB;
  const method = request.method;
  const route = method + ' ' + url.pathname;
  if (method !== 'GET' && request.headers.get('origin') !== url.origin) return error('请求来源无效，请刷新页面重试', 403);
  const data = method === 'POST' ? await request.json<Record<string, unknown>>().catch(() => null) : {};
  if (!data || typeof data !== 'object') return error('请求内容无效');

  if (route === 'POST /api/auth/bootstrap' || route === 'POST /api/auth/login') {
    const { username, password } = data;
    if (!validUsername(username) || !validPassword(password)) return error('用户名或密码不符合要求', 401);
    if (route.endsWith('bootstrap')) {
      if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD || !(await equal(username, env.ADMIN_USERNAME)) || !(await equal(password, env.ADMIN_PASSWORD))) return error('初始化密钥不正确，请检查 ADMIN_USERNAME / ADMIN_PASSWORD', 403);
      const result = await db.prepare("INSERT OR IGNORE INTO users (id,username,password,role) VALUES (?,?,?,'admin')").bind(crypto.randomUUID(), username, await hash(password)).run();
      return result.meta.changes ? ok() : error('管理员已初始化，直接登录即可', 409);
    }
    const user = await db.prepare('SELECT * FROM users WHERE username=?').bind(username).first<User & { password: string }>();
    if (!user || !user.enabled) return error('用户名或密码不正确', 401);
    const attempt = await hash(password, user.password.split(':')[0]);
    if (!(await equal(attempt, user.password))) return error('用户名或密码不正确', 401);
    const session = await signIn(db, user.id, user.password);
    return session ? json({ id: user.id, username: user.username, role: user.role }, 200, { 'Set-Cookie': session }) : error('登录失败，请稍后重试', 401);
  }
  if (route === 'POST /api/auth/logout') {
    await signOut(request, db);
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  const user = await currentUser(request, db);
  if (!user) return error('请先登录', 401);
  if (route === 'GET /api/auth/me') return json(user);
  if (route === 'GET /api/config') return json({ allowExternalAudio: externalEnabled(env) });

  if (url.pathname.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return error('需要管理员权限', 403);
    if (route === 'GET /api/admin/users') return json((await db.prepare('SELECT id,username,role,enabled FROM users ORDER BY username').all()).results);
    if (route === 'POST /api/admin/users') {
      if (!validUsername(data.username) || !validPassword(data.password)) return error('用户名或密码不符合要求（密码至少 12 位）');
      const result = await db.prepare("INSERT OR IGNORE INTO users (id,username,password,role) VALUES (?,?,?,'member')").bind(crypto.randomUUID(), data.username, await hash(data.password)).run();
      return result.meta.changes ? ok() : error('该用户名已存在', 409);
    }
    const action = url.pathname.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/(reset-password|disable)$/);
    if (method === 'POST' && action) {
      const target = await db.prepare("SELECT id FROM users WHERE id=? AND role='member'").bind(action[1]).first();
      if (!target) return error('成员不存在', 404);
      const reset = action[2] === 'reset-password';
      if (reset && !validPassword(data.password)) return error('密码需要 12 到 128 位');
      const update = reset ? db.prepare('UPDATE users SET password=? WHERE id=?').bind(await hash(data.password as string), action[1]) : db.prepare('UPDATE users SET enabled=0 WHERE id=?').bind(action[1]);
      await db.batch([update, db.prepare('DELETE FROM sessions WHERE user_id=?').bind(action[1])]);
      return ok();
    }
  }

  if (route === 'GET /api/search') {
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, 160);
    if ([...query].length < 2) return error('至少输入两个字符再搜索');
    const local = await library(env);
    const matched = local.filter(track => normalize(track.title + ' ' + track.artist).includes(normalize(query)));
    if (matched.length) return json(matched);
    try { return json(await search(query)); } catch { return error('搜索服务暂时不可用，请稍后重试', 502); }
  }
  if (route === 'POST /api/playback/resolve') {
    const track = trackFrom(data.track);
    if (!track) return error('歌曲信息无效');
    let onlineResults: Track[] | undefined;
    if (externalEnabled(env)) {
      // 歌曲自带酷我/网易编号时直接用编号取链，省掉一次搜索
      const direct = (track.source === 'kuwo' || track.source === 'netease') && /^[0-9A-Za-z]{1,40}$/.test(track.id);
      if (!direct) onlineResults = await searchAll((track.title + ' ' + track.artist).trim(), fetch, RESOLVE_SEARCH_MS).catch(() => [] as Track[]);
    }
    const result = await resolvePlayback(env, track, onlineResults);
    return result ? json(result) : error('没有可播放的音频来源：本地曲库没有这首歌，在线来源也未匹配到', 404);
  }
  if (route === 'GET /api/audio/attribution') {
    // 取链归因：落雪命中还是网易兜底（前端展示用，取链结果与音频请求共享缓存）
    if (!externalEnabled(env)) return error('未启用在线播放，请在部署配置中设置 ALLOW_EXTERNAL_AUDIO', 403);
    const kind = url.searchParams.get('kind');
    if (kind !== 'kuwo' && kind !== 'netease' && kind !== 'qq') return error('音频地址无效', 404);
    const id = (url.searchParams.get('id') ?? '').replace(/[^0-9A-Za-z]/g, '');
    if (!id) return error('缺少歌曲编号', 400);
    const budget = audioBudget(url);
    const attribution = await audioAttribution({
      kind, id, br: audioQuality(url), title: url.searchParams.get('title') ?? '', artist: url.searchParams.get('artist') ?? '',
      range: null, useLx: audioProvider(url, env) !== 'direct', useInjahow: injahowEnabled(env),
      nonce: audioNonce(url), budgetMs: budget, log: chainLog,
    });
    // 日志里记录实际生效的预算（客户端传的是不可信上限）
    console.log('[audio] attribution', JSON.stringify({ id, br: audioQuality(url), budget: budget ?? CHAIN_BUDGET_MS, upstream: attribution.upstream, failure: attribution.failure ?? '' }));
    return json(attribution);
  }
  if (route === 'GET /api/audio') {
    const kind = url.searchParams.get('kind');
    const range = request.headers.get('range');
    if (kind === 'library') return streamAudio(env, url.searchParams.get('key') ?? '', range);
    if (kind === 'kuwo' || kind === 'netease' || kind === 'qq') {
      if (!externalEnabled(env)) return error('未启用在线播放，请在部署配置中设置 ALLOW_EXTERNAL_AUDIO', 403);
      const id = (url.searchParams.get('id') ?? '').replace(/[^0-9A-Za-z]/g, '');
      if (!id) return error('缺少歌曲编号', 400);
      const budget = audioBudget(url);
      const streamed = await streamOnlineAudio({
        kind, id, br: audioQuality(url), title: url.searchParams.get('title') ?? '', artist: url.searchParams.get('artist') ?? '',
        range, useLx: audioProvider(url, env) !== 'direct', useInjahow: injahowEnabled(env),
        nonce: audioNonce(url), budgetMs: budget, log: chainLog,
      });
      if (streamed.ok) return streamed.response;
      // 失败分类透传给前端：页面据此给一句短原因，而不是统一的"播放失败"
      console.log('[audio] stream failed', JSON.stringify({ id, budget: budget ?? CHAIN_BUDGET_MS, failure: streamed.failure, detail: streamed.detail.slice(0, 200) }));
      return json({ error: '在线来源暂时没有返回音频，请稍后重试', failure: streamed.failure, detail: streamed.detail.slice(0, 240) }, 502);
    }
    return error('音频地址无效', 404);
  }
  if (route === 'GET /api/lyrics') {
    const parts = (url.searchParams.get('q') ?? '').split('|').map(part => part.trim()).slice(0, 3);
    const title = parts[0] ?? '';
    if (!title) return error('缺少歌曲信息');
    const result = await resolveLyrics(env, title, parts[1] ?? '');
    const payload: LyricsResult = result ?? { lyrics: null, source: '' };
    return json(payload);
  }

  if (route === 'GET /api/favorites') {
    const rows = await db.prepare('SELECT track FROM favorites WHERE user_id=? ORDER BY rowid').bind(user.id).all<{ track: string }>();
    return json(rows.results.map(row => JSON.parse(row.track)));
  }
  if (route === 'POST /api/favorites' || route === 'DELETE /api/favorites') {
    if (method === 'DELETE') await db.prepare('DELETE FROM favorites WHERE user_id=? AND track_key=?').bind(user.id, url.searchParams.get('key') ?? '').run();
    else {
      const track = trackFrom(data.track);
      if (!track) return error('歌曲信息无效');
      await db.prepare('INSERT OR IGNORE INTO favorites VALUES (?,?,?)').bind(user.id, trackKey(track), JSON.stringify(track)).run();
    }
    return ok();
  }

  if (route === 'GET /api/playlists') return json((await db.prepare('SELECT id,title FROM playlists WHERE user_id=? ORDER BY rowid').bind(user.id).all()).results);
  if (route === 'POST /api/playlists') {
    const title = typeof data.title === 'string' ? data.title.trim().slice(0, 120) : '';
    if (!title) return error('请填写歌单名称');
    const result = await db.prepare('INSERT INTO playlists VALUES (?,?,?,NULL)').bind(crypto.randomUUID(), user.id, title).run();
    return result.meta.changes ? ok() : error('歌单创建失败，请稍后重试');
  }
  const playlistId = url.pathname.match(/^\/api\/playlists\/([a-f0-9-]+)(?:\/tracks)?$/)?.[1];
  if (playlistId && (method === 'GET' || method === 'DELETE' || url.pathname.endsWith('/tracks'))) {
    const playlist = await db.prepare('SELECT id,title FROM playlists WHERE id=? AND user_id=?').bind(playlistId, user.id).first();
    if (!playlist) return error('歌单不存在', 404);
    if (url.pathname.endsWith('/tracks')) {
      if (method === 'POST') {
        const track = trackFrom(data.track);
        if (!track) return error('歌曲信息无效');
        await db.prepare('INSERT OR IGNORE INTO playlist_tracks VALUES (?,?,?)').bind(playlistId, trackKey(track), JSON.stringify(track)).run();
        return ok();
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM playlist_tracks WHERE playlist_id=? AND track_key=?').bind(playlistId, url.searchParams.get('key') ?? '').run();
        return ok();
      }
    }
    if (method === 'DELETE') {
      await db.batch([db.prepare('DELETE FROM playlist_tracks WHERE playlist_id=?').bind(playlistId), db.prepare('DELETE FROM playlists WHERE id=? AND user_id=?').bind(playlistId, user.id)]);
      return ok();
    }
    const rows = await db.prepare('SELECT track FROM playlist_tracks WHERE playlist_id=? ORDER BY rowid').bind(playlistId).all<{ track: string }>();
    return json({ ...playlist, tracks: rows.results.map(row => JSON.parse(row.track)) });
  }

  if (route === 'POST /api/import/file') {
    const text = typeof data.text === 'string' ? data.text : '';
    if (!text) return error('文件内容为空');
    try {
      const preview = parseImportFile(text);
      if (preview.tracks.length > IMPORT_TRACK_LIMIT) return error('一次最多导入 ' + IMPORT_TRACK_LIMIT + ' 首');
      return json(preview);
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : '文件解析失败');
    }
  }

  if (route === 'POST /api/qq/playlist/resolve' || route === 'POST /api/qq/playlist/import') {
    // origin=file 表示来自文件导入：即使残留了旧链接也只按文件里的歌曲清单导入
    const fileImport = route.endsWith('/import') && (data.link === undefined || data.origin === 'file');
    const id = fileImport ? null : qqId(data.link);
    if (!id && !fileImport) return error('请粘贴有效的 QQ 音乐公开歌单链接');
    const preview = id ? await qqPlaylist(id) : { title: typeof data.title === 'string' ? data.title.trim().slice(0, 120) || '导入的歌单' : '导入的歌单', tracks: Array.isArray(data.tracks) && data.tracks.length <= IMPORT_TRACK_LIMIT ? data.tracks.map(trackFrom).filter((track): track is Track => track !== null) : [] };    if (!preview) return error('暂时读不到这个 QQ 歌单，可能链接已失效或歌单不是公开状态', 502);
    if (route.endsWith('/resolve')) return json(preview);
    if ((data.target !== 'favorites' && data.target !== 'playlist') || !preview.tracks.length) return error('请选择导入位置，并确认歌单里有歌曲');
    if (preview.tracks.length > IMPORT_TRACK_LIMIT) return error('一次最多导入 ' + IMPORT_TRACK_LIMIT + ' 首');
    const tracks = [...new Map(preview.tracks.map(track => [trackKey(track), track])).values()];
    const newId = crypto.randomUUID();
    const headStatements: D1PreparedStatement[] = data.target === 'playlist' ? [db.prepare('INSERT OR IGNORE INTO playlists VALUES (?,?,?,?)').bind(newId, user.id, preview.title, id)] : [];
    await runChunked(db, headStatements);
    const statements: D1PreparedStatement[] = [];
    for (const track of tracks) {
      if (data.target === 'favorites') statements.push(db.prepare('INSERT OR IGNORE INTO favorites VALUES (?,?,?)').bind(user.id, trackKey(track), JSON.stringify(track)));
      else statements.push(db.prepare('INSERT OR IGNORE INTO playlist_tracks SELECT id,?,? FROM playlists WHERE user_id=? AND (id=? OR source_id=?)').bind(trackKey(track), JSON.stringify(track), user.id, newId, id));
    }
    const added = await runChunked(db, statements);
    return json({ added, skipped: tracks.length - added, total: tracks.length });
  }
  return error('接口不存在', 404);
}

export default { async fetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
  try { return await api(request, env, url); } catch (cause) { console.error('API request failed', url.pathname, cause instanceof Error ? cause.name : 'unknown'); return error('服务暂时不可用，请稍后重试', 500); }
} };
