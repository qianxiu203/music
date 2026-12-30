export type Track = { id: string; title: string; artist: string; album?: string; source: 'qq' | 'netease' | 'kuwo' | 'file' | 'library'; cover?: string };
export type User = { id: string; username: string; role: 'admin' | 'member'; enabled: number };
export type Preview = { title: string; tracks: Track[] };
export type Playlist = { id: string; title: string };
export type PlaybackKind = 'library' | 'kuwo' | 'netease';
export type PlaybackResult = { url: string; kind: PlaybackKind; matchType: '编号匹配' | '歌名匹配' };
export type LyricsResult = { lyrics: string | null; source: string };
/**
 * 取链/出流失败分类：服务端判定后透传给前端，页面据此给一句短原因。
 * 分类只描述"为什么没成"，不携带任何直链或查询参数。
 */
export type FailureKind =
  | 'no_match'            // 上游明确没有这条链（版权限制）
  | 'empty'               // 上游返回空正文
  | 'no_location'         // 重定向没有 Location
  | 'request_timeout'     // 取链请求超时
  | 'request_error'       // 取链请求异常（网络）
  | 'http_error'          // 上游返回 HTTP 错误
  | 'probe_timeout'       // 字节验活超时
  | 'probe_non_audio'     // 字节验活拿到非音频（HTML/JSON 错误页）
  | 'probe_status'        // 字节验活状态码异常
  | 'lx_no_match'         // 落雪所有线路都没有可用直链
  | 'provider_timeout'    // 落雪单条线路超时
  | 'provider_error'      // 落雪线路异常
  | 'fallback_failed'     // 兜底链路也没成
  | 'cancelled'           // 被取消（竞速落败或换歌）
  | 'budget_exhausted'    // 预算用尽
  | 'unknown';            // 未知异常

/** 失败分类的中文短原因（页面提示用） */
export const failureLabel = (kind: string | undefined | null): string => {
  switch (kind) {
    case 'no_match': return '上游没有版权链';
    case 'empty': return '上游返回空结果';
    case 'no_location': return '上游没有给出播放地址';
    case 'request_timeout': return '取链超时';
    case 'request_error': return '取链网络异常';
    case 'http_error': return '上游返回错误';
    case 'probe_timeout': return '音频验活超时';
    case 'probe_non_audio': return '拿到的不是音频';
    case 'probe_status': return '音频地址状态异常';
    case 'lx_no_match': return '落雪线路无可用直链';
    case 'provider_timeout': return '落雪线路超时';
    case 'provider_error': return '落雪线路异常';
    case 'fallback_failed': return '兜底链路也没成功';
    case 'cancelled': return '已取消';
    case 'budget_exhausted': return '等待时间用尽';
    default: return '播放失败';
  }
};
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
  : value === 'library' ? '本地曲库'
  : value === 'none' ? '无可用直链'
  : '未知来源';
