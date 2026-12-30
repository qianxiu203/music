import { describe, expect, it } from 'vitest';
import { detectAudioKind, openUpstream, probeAudio, rangeStart } from '../worker/upstream';

/** 最小可用 MP3：ID3 头 + MPEG 帧 */
function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = new Uint8Array(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = new Uint8Array(417 * 4);
  for (let i = 0; i < 4; i++) frames.set(frame, i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0); mp3.set(frames, header.length);
  return mp3;
}

const audioBytes = tinyMp3();

/** 一直挂着不结束的请求：abort 时立刻结束 */
const hangingFetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  await new Promise<void>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  return new Response('never', { status: 200 });
}) as unknown as typeof fetch;

describe('Range 解析', () => {
  it('取起始偏移', () => {
    expect(rangeStart('bytes=0-11')).toBe(0);
    expect(rangeStart('bytes=1024-2047')).toBe(1024);
    expect(rangeStart('bytes=-500')).toBeNull();
    expect(rangeStart(null)).toBeNull();
    expect(rangeStart('items=0-11')).toBeNull();
  });
});

describe('音频格式识别', () => {
  it('认得常见音频头', () => {
    expect(detectAudioKind(audioBytes)).toBe('mp3');
    expect(detectAudioKind(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]))).toBe('flac');
    expect(detectAudioKind(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]))).toBe('ogg');
    expect(detectAudioKind(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]))).toBe('wav');
    expect(detectAudioKind(new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]))).toBe('m4a');
  });

  it('HTML 错误页不是音频', () => {
    expect(detectAudioKind(new TextEncoder().encode('<html><body>404</body></html>'))).toBeNull();
  });
});

describe('开流：Range 与内容校验', () => {
  it('206 且 Content-Range 与请求一致时放行', async () => {
    const fetcher = (async () => new Response(audioBytes.slice(0, 12), {
      status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length },
    })) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', 'bytes=0-11', { fetcher });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stream.status).toBe(206);
    expect(result.stream.contentRange).toBe('bytes 0-11/' + audioBytes.length);
    expect(result.stream.rangeIgnored).toBe(false);
  });

  it('206 的 Content-Range 对不上时判失败', async () => {
    const fetcher = (async () => new Response(audioBytes.slice(0, 12), {
      status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 100-111/' + audioBytes.length },
    })) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', 'bytes=0-11', { fetcher });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('range_mismatch');
  });

  it('上游对 Range 请求回 200 时如实标记 rangeIgnored', async () => {
    const fetcher = (async () => new Response(audioBytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } })) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', 'bytes=0-11', { fetcher });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stream.status).toBe(200);
    expect(result.stream.rangeIgnored).toBe(true);
  });

  it('首块是 HTML 错误页时判非音频', async () => {
    const fetcher = (async () => new Response('<html>404</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const result = await openUpstream('https://html.test/a.mp3', null, { fetcher });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('non_audio');
  });

  it('上游返回 4xx 时带状态码', async () => {
    const fetcher = (async () => new Response('nope', { status: 403 })) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', null, { fetcher });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('http_status');
    expect(result.ok === false && result.httpStatus).toBe(403);
  });
});

describe('开流：超时分类', () => {
  it('拿响应头超时归为 request_timeout', async () => {
    const result = await openUpstream('https://cdn.test/a.mp3', null, { fetcher: hangingFetcher, timeoutMs: 60 });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('request_timeout');
  });

  it('拿到响应头但首块不来归为 first_chunk_timeout', async () => {
    const fetcher = (async () => new Response(new ReadableStream<Uint8Array>({ start() { /* 永远不产出数据 */ } }), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    })) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', null, { fetcher, timeoutMs: 5000, firstChunkTimeoutMs: 60 });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('first_chunk_timeout');
  });

  it('网络异常归为 request_error', async () => {
    const fetcher = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    const result = await openUpstream('https://cdn.test/a.mp3', null, { fetcher, timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('request_error');
  });
});

describe('字节验活', () => {
  it('拿到音频头时通过，并标出上游是否认了 Range', async () => {
    const fetcher = (async () => new Response(audioBytes.slice(0, 12), {
      status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-11/' + audioBytes.length },
    })) as unknown as typeof fetch;
    const result = await probeAudio('https://cdn.test/a.mp3', { fetcher });
    expect(result.ok).toBe(true);
    expect(result.ok && result.rangeHonored).toBe(true);
  });

  it('HTML 错误页判为 probe_non_audio', async () => {
    const fetcher = (async () => new Response('<html>404</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const result = await probeAudio('https://html.test/a.mp3', { fetcher });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('probe_non_audio');
  });

  it('状态码异常判为 probe_status', async () => {
    const fetcher = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    const result = await probeAudio('https://cdn.test/a.mp3', { fetcher });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('probe_status');
  });

  it('验活超时判为 probe_timeout', async () => {
    const result = await probeAudio('https://cdn.test/a.mp3', { fetcher: hangingFetcher, timeoutMs: 60 });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe('probe_timeout');
  });
});
