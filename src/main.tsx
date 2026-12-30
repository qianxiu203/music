import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { LyricsResult, PlaybackResult, Track, User } from './types';
import { sourceLabel, trackKey, upstreamLabel } from './types';
import { ATTEMPT_WATCHDOGS, TOTAL_ATTEMPT_MS, attemptLadder, attemptQuery, silentWavUrl, type AttemptResult } from './playback';
import './style.css';

type Playlist = { id: string; title: string; tracks?: Track[] };
type Preview = { title: string; tracks: Track[]; fromFile?: boolean };
type PlaySource = { url: string; kind: string; matchType: string };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } });
  const payload = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(payload.error || '请求失败');
  return payload as T;
}
const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds)) return '0:00';
  const min = Math.floor(seconds / 60);
  const sec = Math.floor(seconds % 60);
  return min + ':' + String(sec).padStart(2, '0');
}

function parseLrc(lrc: string) {
  return lrc.split(/\r?\n/).flatMap(line => {
    const matches = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!matches.length || !text) return [];
    return matches.map(match => ({ time: Number(match[1]) * 60 + Number(match[2]), text }));
  }).sort((left, right) => left.time - right.time);
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [mode, setMode] = useState<'login' | 'bootstrap'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [section, setSection] = useState<'search' | 'favorites' | 'playlists' | 'admin'>('search');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [favorites, setFavorites] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selected, setSelected] = useState<Playlist | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [qqLink, setQqLink] = useState('');
  const [target, setTarget] = useState<'favorites' | 'playlist'>('favorites');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<Track | null>(null);
  const [playSource, setPlaySource] = useState<PlaySource | null>(null);
  const [upstream, setUpstream] = useState('');
  const [lyrics, setLyrics] = useState<LyricsResult | null>(null);
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState({ time: 0, duration: 0 });
  const [seek, setSeek] = useState(0);
  const [members, setMembers] = useState<User[]>([]);
  const [memberName, setMemberName] = useState('');
  const [memberPassword, setMemberPassword] = useState('');
  const [newPlaylistTitle, setNewPlaylistTitle] = useState('');
  const audioRef = useRef<HTMLAudioElement>(null);
  // 每次播放自增，用于丢弃换歌前发出的旧请求/旧音频事件
  const playToken = useRef(0);
  const streamActive = useRef(false);
  // 当前真实播放地址（绝对 URL）：媒体事件只认这一条，避免静音解锁片源误触发
  const activeSrc = useRef('');
  // 正在尝试的档位序号：归因结果只认最新一档，旧结果不覆盖新状态
  const attemptIndex = useRef(-1);
  // 音频元素是否已在用户手势里解锁过（iOS Safari 要求）
  const unlocked = useRef(false);

  // toast 自动消失
  const [toastVisible, setToastVisible] = useState(false);
  useEffect(() => {
    if (!status) return;
    setToastVisible(true);
    const timer = setTimeout(() => setToastVisible(false), 5000);
    return () => clearTimeout(timer);
  }, [status]);

  const loadLibrary = async () => {
    const [fav, lists] = await Promise.all([api<Track[]>('/api/favorites'), api<Playlist[]>('/api/playlists')]);
    setFavorites(fav); setPlaylists(lists);
  };
  const loadMembers = async () => setMembers(await api<User[]>('/api/admin/users'));
  useEffect(() => { api<User>('/api/auth/me').then(setUser).catch(() => undefined); }, []);
  useEffect(() => { if (user) loadLibrary().catch(error => setStatus(error.message)); }, [user]);
  useEffect(() => { if (user?.role === 'admin' && section === 'admin') loadMembers().catch(error => setStatus(error.message)); }, [user, section]);

  const stopAudio = () => {
    const audio = audioRef.current;
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    streamActive.current = false;
    activeSrc.current = '';
    setPlaying(false);
    setUpstream('');
    setProgress({ time: 0, duration: 0 });
  };

  /**
   * iOS Safari 解锁：必须在用户手势的同一个任务里 play() 一次，否则后续自动播放会被拒。
   * 用一段 0.1s 静音片源解锁，不出声、不影响正在播放的内容。
   */
  const unlockAudio = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || unlocked.current) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); audio.removeEventListener('playing', onPlaying); resolve(); };
      const onPlaying = () => { unlocked.current = true; finish(); };
      const timer = setTimeout(finish, 800);
      audio.addEventListener('playing', onPlaying);
      audio.src = silentWavUrl();
      audio.load();
      void audio.play().catch(() => finish());
    });
  }, []);

  /**
   * 一次起播尝试：等 'playing'（真正开始出声）算成功；
   * 'error'（服务端 502 / 链路失效）与看门狗超时算失败。
   */
  const tryPlay = useCallback((audio: HTMLAudioElement, url: string, watchdogMs: number) => new Promise<AttemptResult>(resolve => {
    let settled = false;
    const finish = (result: AttemptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('error', onError);
      resolve(result);
    };
    const onPlaying = () => finish('playing');
    const onError = () => finish('error');
    const timer = setTimeout(() => finish('timeout'), watchdogMs);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('error', onError);
    audio.src = url;
    audio.load();
    void audio.play().catch(error => {
      // 换源时旧的 play() 会被 AbortError 打断；只有 NotAllowedError 才是真的被浏览器拦下
      if ((error as { name?: string } | undefined)?.name === 'NotAllowedError') finish('blocked');
    });
  }), []);

  /**
   * 逐档尝试播放：失败就换新链 → 换音质 → 换来源。
   * 上游抽一次风（实测命中率约 5/6）时自动重试，不再一次失败就放弃。
   */
  const runAttempts = useCallback(async (token: number, source: PlaySource) => {
    const audio = audioRef.current;
    if (!audio) return;
    const base = new URL(source.url, window.location.origin).href;
    const plans = attemptLadder(base);
    const deadline = Date.now() + TOTAL_ATTEMPT_MS;
    let reason = '';
    for (let index = 0; index < plans.length; index += 1) {
      if (token !== playToken.current) return;
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      const plan = plans[index];
      const query = attemptQuery(base, plan);
      const audioUrl = new URL('/api/audio?' + query, window.location.origin).href;
      attemptIndex.current = index;
      setStatus(index === 0
        ? '已找到播放地址，正在加载音频…'
        : '正在重试（' + index + '/' + (plans.length - 1) + '·' + plan.label + '）…');
      streamActive.current = true;
      activeSrc.current = audioUrl;
      // 取链归因：与音频请求共用同一次服务端取链（同样的 t 与 budget），说明命中的是哪条链路
      void api<{ upstream: string; detail: string }>('/api/audio/attribution?' + query)
        .then(value => {
          if (token !== playToken.current || attemptIndex.current !== index) return;
          setUpstream(value.upstream);
          if (value.upstream === 'none') reason = value.detail;
        })
        .catch(() => undefined);
      const watchdog = Math.min(ATTEMPT_WATCHDOGS[index] ?? 8000, Math.max(1000, deadline - Date.now()));
      const result = await tryPlay(audio, audioUrl, watchdog);
      if (token !== playToken.current) return;
      streamActive.current = false;
      if (result === 'playing') {
        setPlaying(true);
        setStatus('播放中 · ' + sourceLabel(source.kind as 'library') + '（' + source.matchType + '）');
        return;
      }
      if (result === 'blocked') {
        setStatus('浏览器拦截了自动播放，请点右下角的播放键');
        return;
      }
      activeSrc.current = '';
      audio.pause();
    }
    setPlaying(false);
    setStatus('这条链路暂时没有可用直链' + (reason ? '：' + reason : '') + '。请稍后重试或换一首');
  }, [tryPlay]);

  const play = useCallback(async (track: Track) => {
    const token = ++playToken.current;
    setCurrent(track);
    setLyrics(null);
    setLyricsOpen(false);
    stopAudio();
    // 解锁必须发生在用户手势的同一个任务里
    const unlock = unlockAudio();
    setStatus('正在寻找可播放的来源…');
    try {
      const found = await api<PlaybackResult>('/api/playback/resolve', post({ track }));
      if (token !== playToken.current) return; // 已切换到别的歌，丢弃旧结果
      setPlaySource(found);
      await unlock;
      if (token !== playToken.current) return;
      await runAttempts(token, found);
    } catch (error) {
      if (token !== playToken.current) return;
      setPlaySource(null);
      setStatus(error instanceof Error ? error.message : '这首歌暂时无法播放');
    }
  }, [runAttempts, unlockAudio]);

  // 歌词加载：等播放来源确定后再查（避免与解析请求并发打上游），不阻塞播放
  useEffect(() => {
    if (!current || !playSource) { return; }
    const token = playToken.current;
    const params = encodeURIComponent(current.title + '|' + current.artist);
    api<LyricsResult>('/api/lyrics?q=' + params).then(value => {
      if (token === playToken.current) setLyrics(value);
    }).catch(() => undefined);
  }, [current, playSource]);

  const step = (offset: number) => {
    const rows = section === 'favorites' ? favorites : section === 'playlists' && selected ? selected.tracks ?? [] : results;
    if (!current || !rows.length) return;
    const index = rows.findIndex(row => trackKey(row) === trackKey(current));
    const next = rows[(index + offset + rows.length) % rows.length];
    if (next) void play(next);
  };

  const toggleFavorite = async (track: Track) => {
    const key = trackKey(track);
    try {
      if (favorites.some(item => trackKey(item) === key)) await api('/api/favorites?key=' + encodeURIComponent(key), { method: 'DELETE' });
      else await api('/api/favorites', post({ track }));
      await loadLibrary();
    } catch (error) { setStatus(error instanceof Error ? error.message : '操作失败'); }
  };

  const resolveQQ = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setPreview(null); setStatus('正在读取 QQ 歌单…');
    try {
      const value = await api<Preview>('/api/qq/playlist/resolve', post({ link: qqLink }));
      setPreview({ ...value, fromFile: false });
      setTarget(value.title === '我喜欢' ? 'favorites' : 'playlist');
      setStatus('已读取 ' + value.tracks.length + ' 首，请确认导入位置');
    } catch (error) { setStatus(error instanceof Error ? error.message : '读取歌单失败'); } finally { setBusy(false); }
  };
  const importPreview = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      // 文件导入只带清单不带链接，避免残留链接把文件内容覆盖掉
      const payload = preview.fromFile
        ? { origin: 'file', target, title: preview.title, tracks: preview.tracks }
        : { target, title: preview.title, tracks: preview.tracks, ...(qqLink.trim() ? { link: qqLink.trim() } : {}) };
      const result = await api<{ added: number; skipped: number; total: number }>('/api/qq/playlist/import', post(payload));
      await loadLibrary();
      setStatus('导入完成：新增 ' + result.added + ' 首' + (result.skipped ? '，已有 ' + result.skipped + ' 首跳过' : ''));
      setPreview(null); setQqLink('');
    } catch (error) { setStatus(error instanceof Error ? error.message : '导入失败'); } finally { setBusy(false); }
  };
  const readFile = async (file: File) => {
    try {
      const text = await file.text();
      const value = await api<Preview>('/api/import/file', post({ text, name: file.name }));
      setPreview({ ...value, fromFile: true });
      setTarget('playlist');
      setStatus('文件解析成功：' + value.tracks.length + ' 首。请选择导入位置。');
    } catch (error) { setStatus(error instanceof Error ? error.message : '文件读取失败'); }
  };
  const createPlaylist = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      await api('/api/playlists', post({ title: newPlaylistTitle }));
      setNewPlaylistTitle('');
      await loadLibrary();
      setStatus('歌单已创建');
    } catch (error) { setStatus(error instanceof Error ? error.message : '创建失败'); }
  };
  const openPlaylist = async (id: string) => {
    try { setSelected(await api<Playlist>('/api/playlists/' + id)); } catch (error) { setStatus(error instanceof Error ? error.message : '歌单打开失败'); }
  };
  const deletePlaylist = async (list: Playlist) => {
    if (!window.confirm('删除歌单「' + list.title + '」？歌曲收藏不受影响。')) return;
    try { await api('/api/playlists/' + list.id, { method: 'DELETE' }); if (selected?.id === list.id) setSelected(null); await loadLibrary(); setStatus('歌单已删除'); }
    catch (error) { setStatus(error instanceof Error ? error.message : '删除失败'); }
  };
  const removePlaylistTrack = async (list: Playlist, track: Track) => {
    try {
      await api('/api/playlists/' + list.id + '/tracks?key=' + encodeURIComponent(trackKey(track)), { method: 'DELETE' });
      setSelected(await api<Playlist>('/api/playlists/' + list.id));
    } catch (error) { setStatus(error instanceof Error ? error.message : '移除失败'); }
  };

  const rows = section === 'search' ? results : section === 'favorites' ? favorites : selected?.tracks ?? [];
  const heading = section === 'search' ? '搜索结果' : section === 'favorites' ? '我的收藏' : selected?.title ?? '我的歌单';

  const login = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setLoginError('');
    try {
      if (mode === 'bootstrap') await api('/api/auth/bootstrap', post({ username, password }));
      setUser(await api<User>('/api/auth/login', post({ username, password }))); setPassword('');
    } catch (error) { setLoginError(error instanceof Error ? error.message : '登录失败'); } finally { setBusy(false); }
  };
  const logout = async () => { await api('/api/auth/logout', post({})).catch(() => undefined); playToken.current++; stopAudio(); setUser(null); setCurrent(null); setPlaySource(null); };

  const searchTracks = async (event: React.FormEvent) => {
    event.preventDefault();
    if (query.trim().length < 2) { setStatus('至少输入两个字符'); return; }
    setBusy(true); setStatus('搜索中…');
    try { const found = await api<Track[]>('/api/search?q=' + encodeURIComponent(query.trim())); setResults(found); setStatus('找到 ' + found.length + ' 首'); }
    catch (error) { setStatus(error instanceof Error ? error.message : '搜索失败'); } finally { setBusy(false); }
  };

  const trackRow = (track: Track, index: number) => (
    <div className={'track-row ' + (current && trackKey(current) === trackKey(track) ? 'playing' : '')} key={trackKey(track) + index}>
      <span className="track-number">{String(index + 1).padStart(2, '0')}</span>
      <button className="track-main" onClick={() => play(track)}>
        <span className="cover">{track.title.slice(0, 1)}</span>
        <span className="track-copy"><b>{track.title}</b><small>{track.artist || '未知歌手'}{track.album ? ' · ' + track.album : ''}</small></span>
      </button>
      <span className="source-tag">{track.source === 'qq' ? 'QQ' : track.source === 'kuwo' ? '酷我' : track.source === 'netease' ? '网易' : track.source === 'library' ? '曲库' : '文件'}</span>
      <div className="track-actions">
        {section === 'playlists' && selected && <button className="icon-button" title="从歌单移除" onClick={() => removePlaylistTrack(selected, track)}>−</button>}
        <button className={'icon-button heart ' + (favorites.some(item => trackKey(item) === trackKey(track)) ? 'liked' : '')} title={favorites.some(item => trackKey(item) === trackKey(track)) ? '取消收藏' : '加入收藏'} onClick={() => toggleFavorite(track)}>{favorites.some(item => trackKey(item) === trackKey(track)) ? '♥' : '♡'}</button>
        <button className="play-small" title="播放" onClick={() => play(track)}>▶</button>
      </div>
    </div>
  );

  const lrcLines = lyrics?.lyrics ? parseLrc(lyrics.lyrics) : [];
  const activeLine = lrcLines.reduce((found, line, index) => line.time <= progress.time + 0.2 ? index : found, -1);
  const lyricsBodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!lyricsOpen || activeLine < 0) return;
    const body = lyricsBodyRef.current;
    const line = body?.children[activeLine] as HTMLElement | undefined;
    line?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [lyricsOpen, activeLine]);

  if (!user) return <main className="login-shell"><div className="login-card"><div className="brand-mark">听</div><p className="eyebrow">私人音乐空间</p><h1>给音乐一个安静的小岛。</h1><p className="muted">登录你的个人音乐空间。</p><form className="login-form" onSubmit={login}><label>用户名<input value={username} onChange={event => setUsername(event.target.value)} required minLength={2} /></label><label>密码<input type="password" value={password} onChange={event => setPassword(event.target.value)} required minLength={12} /></label>{loginError && <p className="error">{loginError}</p>}<button className="primary wide" disabled={busy}>{busy ? '请稍候…' : mode === 'login' ? '登录' : '初始化管理员并登录'}</button></form><button className="text-button" onClick={() => setMode(mode === 'login' ? 'bootstrap' : 'login')}>{mode === 'login' ? '首次部署？初始化管理员' : '返回登录'}</button><p className="small muted">首个管理员的账号密码来自部署时配置的 Cloudflare 密钥。</p></div></main>;

  const rowsMarkup = rows.length ? rows.map(trackRow) : <div className="empty-card">{section === 'search' ? '搜索一首歌看看结果。' : '这里还没有歌曲。'}</div>;

  return <div className="app-shell">
    <aside className="sidebar">
      <a className="brand" href="/" onClick={event => { event.preventDefault(); setSection('search'); setSelected(null); }}><span className="brand-mark">听</span><span>听屿<small>你的音乐空间</small></span></a>
      <nav>
        <p className="nav-label">音乐</p>
        <button className={'nav-item ' + (section === 'search' ? 'active' : '')} onClick={() => { setSection('search'); setSelected(null); }}>⌕ <span>发现音乐</span></button>
        <button className={'nav-item ' + (section === 'favorites' ? 'active' : '')} onClick={() => { setSection('favorites'); setSelected(null); }}>♡ <span>我的收藏</span></button>
        <button className={'nav-item ' + (section === 'playlists' ? 'active' : '')} onClick={() => { setSection('playlists'); setSelected(null); }}>▤ <span>我的歌单</span></button>
        {user.role === 'admin' && <><p className="nav-label admin-label">管理</p><button className={'nav-item ' + (section === 'admin' ? 'active' : '')} onClick={() => setSection('admin')}>⚙ <span>成员管理</span></button></>}
      </nav>
      <div className="account"><div className="avatar">{user.username.slice(0, 1).toUpperCase()}</div><div className="account-info"><b>{user.username}</b><small>{user.role === 'admin' ? '管理员' : '成员'}</small></div><button className="icon-button" title="退出登录" onClick={logout}>↗</button></div>
    </aside>
    <main className="main">
      <header className="topbar"><span className="mobile-brand">听屿</span><span className="top-note">好歌要慢慢听。</span><span className="top-user">{user.username}</span></header>
      {section === 'search' && <section className="hero"><div className="hero-copy"><p className="eyebrow">私人音乐空间</p><h1>找到此刻<br /><em>想听的那一首。</em></h1><p className="muted">输入歌名或歌手，按下播放。</p></div><form className="search-box" onSubmit={searchTracks}><span>⌕</span><input placeholder="歌名或歌手…" value={query} onChange={event => setQuery(event.target.value)} /><button className="primary" disabled={busy}>搜索</button></form><div className="hero-decoration"><div className="disc"><div /></div></div></section>}
      {section === 'playlists' && !selected && <section className="section-heading"><p className="eyebrow">你的收藏夹</p><h1>我的歌单</h1><p className="muted">创建歌单，或从 QQ 音乐导入。</p></section>}
      {section !== 'admin' && <section className="content">
        <div className="content-heading"><div><p className="eyebrow">{section === 'search' ? '搜索结果' : '你的曲库'}</p><h2>{heading}</h2></div>
          {section === 'search' && <button className="secondary" onClick={() => setSection('playlists')}>导入 QQ 歌单</button>}
        </div>
        {section === 'playlists' && !selected ? <>
          <form className="playlist-create" onSubmit={createPlaylist}><input placeholder="新歌单名称…" value={newPlaylistTitle} onChange={event => setNewPlaylistTitle(event.target.value)} required maxLength={120} /><button className="primary">创建歌单</button></form>
          <div className="playlist-grid">{playlists.length ? playlists.map(list => <div key={list.id} className="playlist-card-wrap"><button className="playlist-card" onClick={() => openPlaylist(list.id)}><span className="playlist-art">♫</span><b>{list.title}</b><small>打开歌单</small></button><button className="icon-button playlist-delete" title="删除歌单" onClick={() => deletePlaylist(list)}>🗑</button></div>) : <div className="empty-card">还没有歌单，先创建一个吧。</div>}</div>
        </> : <><div className="track-head"><span>#</span><span>歌曲</span><span>来源</span><span>操作</span></div>{rowsMarkup}</>}
        {section === 'favorites' && <div className="inline-import"><span>把 QQ 音乐的歌单带过来</span><button className="secondary" onClick={() => setSection('playlists')}>去导入</button></div>}
      </section>}
      {section === 'playlists' && !selected && <section className="import-panel">
        <div><p className="eyebrow">QQ 音乐</p><h2>把歌单带过来</h2><p className="muted">先预览，再选择保存到收藏或新建歌单。</p></div>
        <form className="import-form" onSubmit={resolveQQ}><input placeholder="粘贴 QQ 音乐公开歌单链接" value={qqLink} onChange={event => setQqLink(event.target.value)} /><button className="secondary" disabled={busy}>读取歌单</button></form>
        <label className="file-button">导入文件<input type="file" accept=".json,.csv,.txt" onChange={event => { const file = event.target.files?.[0]; if (file) void readFile(file); event.target.value = ''; }} /></label>
      </section>}
      {selected && <button className="text-button back-button" onClick={() => setSelected(null)}>← 返回歌单列表</button>}
      {section === 'admin' && <section className="content">
        <div className="content-heading"><div><p className="eyebrow">站点管理</p><h2>成员管理</h2></div></div>
        <form className="member-form" onSubmit={async event => { event.preventDefault(); try { await api('/api/admin/users', post({ username: memberName, password: memberPassword })); setMemberName(''); setMemberPassword(''); setStatus('成员已创建'); await loadMembers(); } catch (error) { setStatus(error instanceof Error ? error.message : '创建成员失败'); } }}>
          <input placeholder="成员用户名" value={memberName} onChange={event => setMemberName(event.target.value)} required minLength={2} />
          <input placeholder="临时密码（至少 12 位）" type="password" value={memberPassword} onChange={event => setMemberPassword(event.target.value)} required minLength={12} />
          <button className="primary">添加成员</button>
        </form>
        <div className="member-list">{members.map(member => <div className="member-row" key={member.id}><span className="avatar">{member.username.slice(0, 1)}</span><b>{member.username}</b><span className="muted">{member.role === 'admin' ? '管理员' : member.enabled ? '已启用' : '已停用'}</span>{member.role === 'member' && <button className="secondary" onClick={async () => { const next = window.prompt('输入新密码（至少 12 位）'); if (next) { try { await api('/api/admin/users/' + member.id + '/reset-password', post({ password: next })); setStatus('密码已重置，该成员需要重新登录'); } catch (error) { setStatus(error instanceof Error ? error.message : '重置失败'); } } }}>重置密码</button>}{member.role === 'member' && member.enabled === 1 && <button className="danger-button" onClick={async () => { try { await api('/api/admin/users/' + member.id + '/disable', post({})); await loadMembers(); setStatus('成员已停用'); } catch (error) { setStatus(error instanceof Error ? error.message : '停用失败'); } }}>停用</button>}</div>)}</div>
      </section>}
      {preview && <div className="modal-backdrop"><section className="preview-modal">
        <button className="modal-close" onClick={() => setPreview(null)}>×</button>
        <p className="eyebrow">导入预览{preview.fromFile ? ' · 来自文件' : ' · 来自 QQ 音乐'}</p>
        <h2>{preview.title}</h2>
        <p className="muted">共 {preview.tracks.length} 首</p>
        <div className="preview-list">{preview.tracks.map((track, index) => <div key={trackKey(track) + index}><span>{String(index + 1).padStart(2, '0')}</span><b>{track.title}</b><small>{track.artist}</small></div>)}</div>
        <div className="target-switch"><button className={target === 'favorites' ? 'selected' : ''} onClick={() => setTarget('favorites')}>合并到收藏</button><button className={target === 'playlist' ? 'selected' : ''} onClick={() => setTarget('playlist')}>创建为新歌单</button></div>
        <button className="primary wide" disabled={busy} onClick={importPreview}>{target === 'favorites' ? '确认合并到收藏' : '确认创建并导入'}</button>
      </section></div>}
    </main>
    <footer className="player">
      <div className="player-song"><div className="mini-cover">{current?.title.slice(0, 1) ?? '♫'}</div><div><b>{current?.title ?? '选择一首歌'}</b><small>{current?.artist ?? '搜索后开始聆听'}</small></div></div>
      <div className="player-center">
        <button className="player-skip" title="上一首" disabled={!current} onClick={() => step(-1)}>⏮</button>
        <button className="player-play" disabled={!playSource || !current} onClick={() => {
          const audio = audioRef.current;
          if (!audio) return;
          if (playing && !audio.paused) { audio.pause(); setPlaying(false); return; }
          // 之前失败过（地址失效）：重新走一遍取链与尝试
          if ((!audio.src || audio.error) && current) { void play(current); return; }
          void audio.play().then(() => setPlaying(true)).catch(() => setStatus('播放失败，这首歌可能暂时不可用'));
        }}>{playing ? '⏸' : '▶'}</button>
        <button className="player-skip" title="下一首" disabled={!current} onClick={() => step(1)}>⏭</button>
        <div className="player-progress">
          <span className="time">{formatTime(progress.time)}</span>
          <input type="range" min={0} max={progress.duration || 0} step={1} value={seek || progress.time} onChange={event => setSeek(Number(event.target.value))} onMouseUp={() => { const audio = audioRef.current; if (audio && seek) { audio.currentTime = seek; setSeek(0); } }} onTouchEnd={() => { const audio = audioRef.current; if (audio && seek) { audio.currentTime = seek; setSeek(0); } }} disabled={!playSource} aria-label="播放进度" />
          <span className="time">{formatTime(progress.duration)}</span>
        </div>
        {lyrics && <button className="lyrics-button" onClick={() => setLyricsOpen(true)}>歌词</button>}
      </div>
      <div className="player-state">
        {playSource ? <span className="source-badge">{sourceLabel(playSource.kind as 'library')} · {playSource.matchType}{upstream ? ' · ' + upstreamLabel(upstream) : ''}</span> : current ? <span className="source-badge muted-badge">未找到可播放来源</span> : <span className="source-badge muted-badge">待播放</span>}
      </div>
      <audio ref={audioRef} preload="none"
        onTimeUpdate={() => setProgress(previous => ({ ...previous, time: audioRef.current?.currentTime ?? 0 }))}
        onDurationChange={() => setProgress(previous => ({ ...previous, duration: audioRef.current?.duration ?? 0 }))}
        onPlay={() => { const audio = audioRef.current; if (audio && activeSrc.current && audio.currentSrc === activeSrc.current) setPlaying(true); }}
        onPause={() => { const audio = audioRef.current; if (audio && activeSrc.current && audio.currentSrc === activeSrc.current) setPlaying(false); }}
        onError={() => {
          // 尝试进行中的错误交给尝试流程（tryPlay 的 error 监听器）处理
          if (streamActive.current) return;
          const audio = audioRef.current;
          if (!audio || !activeSrc.current || audio.currentSrc !== activeSrc.current) return;
          activeSrc.current = '';
          setPlaying(false);
          setStatus('音频加载失败，来源可能已失效，请重试或换一首');
        }}
        onEnded={() => {
          const audio = audioRef.current;
          // 静音解锁片源播完不换歌
          if (!audio || audio.currentSrc.startsWith('data:')) return;
          if (activeSrc.current && audio.currentSrc === activeSrc.current) step(1);
        }}
      />
    </footer>
    {lyricsOpen && <div className="modal-backdrop lyrics-modal" onClick={event => { if (event.target === event.currentTarget) setLyricsOpen(false); }}>
      <section className="preview-modal">
        <button className="modal-close" onClick={() => setLyricsOpen(false)}>×</button>
        <p className="eyebrow">歌词{lyrics?.source ? ' · ' + lyrics.source : ''}</p>
        <h2>{current?.title ?? '歌词'}</h2>
        <p className="muted">{current?.artist}</p>
        <div className="lyrics-body" ref={lyricsBodyRef}>{lrcLines.length ? lrcLines.map((line, index) => <p key={index} className={index === activeLine ? 'active' : ''}>{line.text}</p>) : <p className="muted">{lyrics ? '这首歌暂时找不到歌词。' : '正在查找歌词…'}</p>}</div>
      </section>
    </div>}
    {status && toastVisible && <div className="toast" role="status">{status}</div>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
