import { cleanText, type Track } from './types';

export type ImportPreview = { title: string; tracks: Track[] };

const clean = (value: string) => cleanText(value.replace(/&\w+;/g, ' '));

/** 一行 CSV 的解析：支持双引号包裹、引号内逗号与成对引号转义。 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const c = line[index];
    if (quoted) {
      if (c === '"' && line[index + 1] === '"') { current += '"'; index++; }
      else if (c === '"') quoted = false;
      else current += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { fields.push(current); current = ''; }
    else current += c;
  }
  fields.push(current);
  return fields.map(field => field.trim());
}

/** 按引号内的换行也算内容的方式拆出 CSV 行。 */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const flushField = () => { row.push(field.trim()); field = ''; };
  const flushRow = () => { flushField(); if (row.some(cell => cell !== '')) rows.push(row); row = []; };
  for (let index = 0; index < text.length; index++) {
    const c = text[index];
    if (quoted) {
      if (c === '"' && text[index + 1] === '"') { field += '"'; index++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') flushField();
    else if (c === '\n') flushRow();
    else if (c === '\r') { /* 忽略，交给 \n */ }
    else field += c;
  }
  flushRow();
  return rows;
}

const TITLE_HEADERS = ['title', 'songname', 'song', 'name', '歌名', '歌曲', '歌曲名', '标题', '音乐标题'];
const ARTIST_HEADERS = ['artist', 'author', 'singer', ' singers', '歌手', '歌手名', '艺人', '演唱者', '艺术家'];
const ALBUM_HEADERS = ['album', '专辑', '专辑名', '唱片'];

const headerIndex = (headers: string[], names: string[]) => headers.findIndex(header => names.includes(header.trim().toLowerCase() === header.trim() ? header.trim().toLowerCase() : header.trim()));

function fromHeaderRows(rows: string[][]): Track[] | null {
  const headers = rows[0].map(cell => cell.toLowerCase());
  const titleAt = headers.findIndex(header => TITLE_HEADERS.includes(header));
  if (titleAt < 0) return null;
  const artistAt = headers.findIndex(header => ARTIST_HEADERS.includes(header));
  const albumAt = headers.findIndex(header => ALBUM_HEADERS.includes(header));
  return rows.slice(1).flatMap(row => {
    const title = clean(row[titleAt] ?? '');
    const artist = clean(artistAt >= 0 ? row[artistAt] ?? '' : '');
    const album = clean(albumAt >= 0 ? row[albumAt] ?? '' : '');
    return title ? [{ id: title + '|' + artist, title, artist, album: album || undefined, source: 'file' as const }] : [];
  });
}

/** 支持三种格式：JSON（对象数组或 {items|tracks|songs:[...]}）、CSV（带表头或 歌名,歌手 顺序）、逐行文本（歌名 - 歌手 / 制表符 / 逗号）。 */
export function parseImportFile(raw: string): ImportPreview {
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('文件是空的');
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const value = JSON.parse(text) as Record<string, unknown> | unknown[];
      const rows = Array.isArray(value) ? value : (value.items ?? value.tracks ?? value.songs ?? value.playlist);
      if (Array.isArray(rows)) {
        const tracks = rows.flatMap(row => {
          const entry = row as Record<string, unknown>;
          const title = clean(String(entry.title ?? entry.name ?? entry.songname ?? ''));
          const artist = clean(String(entry.artist ?? entry.author ?? entry.singer ?? entry.songartists ?? ''));
          const album = clean(String(entry.album ?? entry.albumname ?? ''));
          return title ? [{ id: title + '|' + artist, title, artist, album: album || undefined, source: 'file' as const }] : [];
        });
        if (tracks.length) return { title: clean(String((value as Record<string, unknown>).title ?? (value as Record<string, unknown>).name ?? '')) || '导入的歌单', tracks };
        throw new Error('JSON 里没有识别到歌曲，请检查字段名（歌名用 title/name，歌手用 artist/singer）');
      }
      throw new Error('JSON 里没有找到歌曲数组');
    } catch (cause) {
      if (cause instanceof Error && !/^Unexpected token|^JSON/.test(cause.message) || (cause instanceof Error && cause.message.includes('识别到'))) throw cause;
      throw new Error('JSON 解析失败，请检查文件格式');
    }
  }
  if (text.includes(',')) {
    const rows = csvRows(text);
    const fromHeader = fromHeaderRows(rows);
    if (fromHeader?.length) return { title: '导入的歌单', tracks: fromHeader };
    const positional = rows.flatMap(row => {
      const title = clean(row[0] ?? '');
      const artist = clean(row[1] ?? '');
      const album = clean(row[2] ?? '');
      return title ? [{ id: title + '|' + artist, title, artist, album: album || undefined, source: 'file' as const }] : [];
    });
    if (positional.length) return { title: '导入的歌单', tracks: positional };
    throw new Error('CSV 没有识别到歌曲，第一列应为歌名，第二列为歌手');
  }
  const tracks = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).flatMap(line => {
    const parts = line.split(/\t|\s+-\s+|\s+–\s+|,/).map(part => part.trim()).filter(Boolean);
    const title = clean(parts[0] ?? '');
    const artist = clean(parts.slice(1).join(' / '));
    return title ? [{ id: title + '|' + artist, title, artist, source: 'file' as const }] : [];
  });
  if (!tracks.length) throw new Error('没有识别到歌曲。每行写一首，例如：歌名 - 歌手');
  return { title: '导入的歌单', tracks };
}
