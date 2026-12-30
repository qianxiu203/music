export type Track = { id: string; title: string; artist: string; album?: string; source: 'qq' | 'netease' | 'kuwo' | 'file' | 'library'; cover?: string };
export type User = { id: string; username: string; role: 'admin' | 'member'; enabled: number };
export type Preview = { title: string; tracks: Track[] };
export type Playlist = { id: string; title: string };
export type PlaybackKind = 'library' | 'kuwo' | 'netease';
export type PlaybackResult = { url: string; kind: PlaybackKind; matchType: '编号匹配' | '歌名匹配' };
export type LyricsResult = { lyrics: string | null; source: string };
export const trackKey = (track: Track) => track.source + ':' + track.id;
export const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
export const cleanText = (value: string) => value.replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
export const sourceLabel = (kind: PlaybackKind) => kind === 'library' ? '本地曲库' : kind === 'kuwo' ? '酷我在线' : '网易在线';
/** 在线音频的实际来源：injahow 命中 / 落雪命中 / 网易兜底 / 平台直链 / 取链失败 */
export const upstreamLabel = (value: string) => value === 'injahow' ? 'injahow 音源'
  : value === 'lx' ? '落雪音源'
  : value === 'outer' ? '网易兜底'
  : value === 'kuwo' ? '酷我直链'
  : value === 'netease' ? '网易直链'
  : value === 'none' ? '无可用直链'
  : '未知来源';
