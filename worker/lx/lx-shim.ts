/**
 * 落雪（LX Music）自定义源在 Cloudflare Worker 环境的宿主垫片。
 *
 * 来源：本文件移植自 qianxiu203/music-Solara 的 nogd 分支 functions/lib/lx-shim.ts
 * （已实测：workerd 禁止 new Function/eval，源脚本必须构建期静态打包、顶层执行）。
 * 移植时只裁掉了 Solara 双源并存用的多源登记簿（sourceRegistry / activeSourceKey /
 * pendingInited）与旧单例入口相关统计字段，取链核心（lx.request 契约、有界读取、
 * 纯 JS MD5、同步 AES-128-ECB）逐字保持一致，未重新发明。
 *
 * 模拟洛雪宿主注入的 globalThis.lx 接口（on/send/request/EVENT_NAMES/version/env/utils）。
 * 网络请求统一走传入的 fetchImpl（Worker 环境即全局 fetch），保证源脚本网络行为可审计。
 *
 * request 契约（按 pdone allinone v1.0.0 的 src/http.js 逐行核验）：
 *   lx.request(url, { method?, timeout?, headers?, body? }, callback) → abort()
 *   callback(error, { statusCode, body, headers? })
 *   body 恒为字符串，脚本自行 JSON 解析；脚本读取返回值仅当作 abort 函数（typeof 判断）。
 *   无回调形态返回 Promise<LxResponseLike>（重载兼容）。
 *
 * 垫片 utils 契约（allinone v1.0.0 的 src/providers/wy.js buildWyEapi 实测调用）：
 *   utils.crypto.md5(text)                                  → 32 位小写 hex
 *   utils.crypto.aesEncrypt(data, 'aes-128-ecb', key, '')    → Uint8Array（同步）
 *   utils.buffer.from(text, 'base64')                       → Uint8Array
 *   utils.buffer.bufToString(bytes, 'hex'|'base64'|默认 utf8) → string
 *
 * 超时控制：
 * - 源脚本每个后端请求自带 timeout；垫片将其钳制到
 *   min(脚本 timeout, maxRequestTimeoutMs, deadlineAt 剩余)，避免串行链最坏耗时无界。
 * - 响应体有界读取：API JSON 256KiB、携带 Range 头的媒体探测 4096 字节；
 *   读满即 cancel reader，忽略 Range 的 200 音频不会整曲下载。
 */

export interface LxRequestOptions {
  url?: string;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface LxResponseLike {
  statusCode: number;
  body: unknown;
  headers?: Record<string, string>;
  /** 响应体原始文本（有界读取后解码；二进制探测为前缀解码，供 HTML 判定） */
  raw?: string;
  /** 实际读取的字节数（有界读取；0 = 无响应体） */
  bytes?: number;
}

export type LxRequestCallback = (error: Error | null, response?: LxResponseLike) => void;

/** 回调形态返回的真实中断函数：幂等，取消在途 fetch 并让回调以取消错误收尾 */
export type LxRequestAbortFn = () => void;

/** 源脚本 handler：LX 协议返回纯 URL 字符串，兼容返回 { url } 的写法 */
export type LxRequestHandler = (data: {
  action: string;
  source: string;
  info: { musicInfo: Record<string, unknown>; type: string };
}) => Promise<string | { url: string }>;

export type LxEventHandler = (data: unknown) => void;

export const EVENT_NAMES = Object.freeze({
  request: 'request',
  inited: 'inited',
  updateAlert: 'updateAlert',
});

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/** 未设置 maxRequestTimeoutMs 时不做钳制 */
const UNLIMITED = Number.POSITIVE_INFINITY;
/** API JSON 有界读取上限 */
export const API_BODY_MAX_BYTES = 256 * 1024;
/** 携带 Range 头的媒体/探测请求读取上限：仅需前缀做 HTML/魔数判定 */
export const MEDIA_PROBE_MAX_BYTES = 4096;

export interface LxShimOptions {
  /** 单个 lx.request 的最大耗时（钳制源脚本传入的 timeout） */
  maxRequestTimeoutMs?: number;
  log?: (message: string, ...rest: unknown[]) => void;
  /** 请求级取消信号（工厂实例：整次取链的 AbortController） */
  signal?: AbortSignal;
  /** 请求级绝对截止（Date.now() 基准）；单请求 timeout 额外钳制到其剩余 */
  deadlineAt?: number;
}

/** performRequest 内部句柄：promise + 真实取消入口 */
interface RequestRun {
  promise: Promise<LxResponseLike>;
  abort: LxRequestAbortFn;
}

export class LxShim {
  /** inited 载荷（源脚本登记的平台与音质声明） */
  initedPayload: {
    status?: boolean;
    sources?: Record<string, { name?: string; actions?: string[]; qualitys?: string[] }>;
    [key: string]: unknown;
  } | null = null;

  private readonly eventHandlers: Record<string, LxEventHandler[]> = {};
  /** 在途请求控制器登记（abort 清理与 signal 联动用） */
  private readonly inFlightControllers = new Set<AbortController>();
  /** 请求级取消信号：abort 时同时取消全部在途 lx.request */
  private requestSignal: AbortSignal | null = null;

  constructor(
    fetchImpl: typeof fetch,
    private readonly options: LxShimOptions = {},
  ) {
    // workerd 要求 fetch 以 globalThis 为调用者（否则报 Illegal invocation），
    // 这里统一绑定，避免宿主注入的 fetch 被当作实例方法调用。
    this.fetchImpl = fetchImpl.bind(globalThis) as typeof fetch;
    this.requestSignal = options.signal ?? null;
    if (options.signal) {
      options.signal.addEventListener(
        'abort',
        () => {
          this.abortAllInFlight();
        },
        { once: true },
      );
    }
  }

  private readonly fetchImpl: typeof fetch;

  /** 注入源脚本沙箱的 lx 对象 */
  get api(): Record<string, unknown> {
    return {
      version: '2.0.0',
      env: 'web',
      EVENT_NAMES,
      on: (event: string, handler: LxRequestHandler | LxEventHandler) => this.on(event, handler),
      send: (event: string, data: unknown) => this.send(event, data),
      request: (
        urlOrOptions: string | LxRequestOptions,
        requestOptions?: LxRequestOptions,
        callback?: LxRequestCallback,
      ) => this.request(urlOrOptions, requestOptions, callback),
      utils: {
        crypto: {
          md5: (value: string) => md5Hex(value),
          // allinone v1.0.0 网易官方 eapi 后端使用（src/providers/wy.js buildWyEapi）
          aesEncrypt: (value: string, algorithm: string, key: string) =>
            aesEcbEncryptToBytes(value, algorithm, key),
        },
        buffer: {
          from: (value: string, encoding?: string) =>
            encoding === 'base64' ? bytesFromBase64(value) : utf8Bytes(value),
          bufToString: (buf: Uint8Array, encoding?: string) =>
            encoding === 'base64'
              ? bytesToBase64(buf)
              : encoding === 'hex'
                ? bytesToHex(buf)
                : bytesToUtf8(buf),
        },
      },
    };
  }

  on(event: string, handler: LxRequestHandler | LxEventHandler): void {
    if (event === EVENT_NAMES.request) return;
    (this.eventHandlers[event] ||= []).push(handler as LxEventHandler);
  }

  send(event: string, data: unknown): void {
    if (event === EVENT_NAMES.inited) {
      this.initedPayload = data as LxShim['initedPayload'];
      const sources = data && typeof data === 'object' ? (data as { sources?: Record<string, { name?: string }> }).sources : undefined;
      this.log(`[LX] 源初始化完成，平台: ${Object.keys(sources || {}).join(',') || '无'}`);
    }
    // updateAlert 等其余事件在服务端无宿主接收，忽略
  }

  /**
   * lx.request：回调 + Promise 双形态。
   * - 回调形态：返回真实 abort 函数（源脚本据此取消在途 fetch；回调最多执行一次）。
   * - 无回调形态：返回 Promise（reject 语义同回调 error）。
   */
  request(
    urlOrOptions: string | LxRequestOptions,
    requestOptions?: LxRequestOptions,
    callback?: LxRequestCallback,
  ): Promise<LxResponseLike> | LxRequestAbortFn {
    const options: LxRequestOptions =
      typeof urlOrOptions === 'string' ? { ...requestOptions, url: urlOrOptions } : { ...urlOrOptions };

    const run = this.performRequest(options);

    if (typeof callback === 'function') {
      const abort = run.abort;
      let settled = false;
      run.promise.then(
        (response) => {
          if (settled) return;
          settled = true;
          callback(null, response);
        },
        (error: Error) => {
          if (settled) return;
          settled = true;
          callback(error);
        },
      );
      return () => {
        abort();
      };
    }
    return run.promise;
  }

  /** 请求级 signal 触发：取消全部在途请求 */
  private abortAllInFlight(): void {
    for (const controller of this.inFlightControllers) {
      try {
        controller.abort();
      } catch {
        // 已终止的 controller，忽略
      }
    }
    this.inFlightControllers.clear();
  }

  private performRequest(options: LxRequestOptions): RequestRun {
    const url = String(options.url || '');
    if (!url) {
      return {
        promise: Promise.reject(new Error('[LX] request 缺少 url')),
        abort: () => {},
      };
    }

    const method = (options.method || 'GET').toUpperCase();
    const scriptTimeout = Number(options.timeout) || DEFAULT_REQUEST_TIMEOUT_MS;
    const clamp = this.options.maxRequestTimeoutMs ?? UNLIMITED;
    let timeoutMs = Math.max(0, Math.min(scriptTimeout, clamp));
    const deadlineAt = this.options.deadlineAt;
    if (deadlineAt != null && Number.isFinite(deadlineAt)) {
      timeoutMs = Math.min(timeoutMs, Math.max(0, deadlineAt - Date.now()));
    }

    const headers = new Headers(options.headers || {});
    if (options.body != null && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
    }

    const controller = new AbortController();
    // 携带 Range 头的请求是媒体/魔数探测：有界读取 4096 字节；其余 API JSON 256KiB
    const isMediaProbe = Array.from(headers.keys()).some((key) => key.toLowerCase() === 'range');
    const maxBytes = isMediaProbe ? MEDIA_PROBE_MAX_BYTES : API_BODY_MAX_BYTES;
    this.inFlightControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      host = url.slice(0, 40);
    }

    let aborted = false;
    const abort = () => {
      aborted = true;
      try {
        controller.abort();
      } catch {
        // 已终止，忽略
      }
    };

    const promise = (async (): Promise<LxResponseLike> => {
      let onExternalAbort: (() => void) | null = null;
      const signal = this.requestSignal;
      if (signal && !signal.aborted) {
        onExternalAbort = () => abort();
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : options.body,
          signal: controller.signal,
        } as RequestInit);

        // 有界读取：读满 maxBytes 或流结束即 cancel，忽略 Range 的 200 音频不会整曲下载
        const read = await readBodyBounded(response, maxBytes);
        const durationMs = Date.now() - startedAt;
        const ok = response.status >= 200 && response.status < 300;
        this.log(`[LX] 后端请求 ${host} ${ok ? '✓' : '✗'} HTTP ${response.status} ${durationMs}ms`);

        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value: string, key: string) => {
          responseHeaders[key] = value;
        });
        return {
          statusCode: response.status,
          body: read.text,
          headers: responseHeaders,
          raw: read.text,
          bytes: read.bytesRead,
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message = error instanceof Error ? error.message : String(error);
        const timedOut = message.includes('abort') || message.includes('Abort') || aborted;
        this.log(`[LX] 后端请求 ${host} ✗ ${durationMs}ms (${timedOut ? 'timeout' : message})`);
        throw error instanceof Error ? error : new Error(String(error));
      } finally {
        if (onExternalAbort && signal) signal.removeEventListener('abort', onExternalAbort);
        this.inFlightControllers.delete(controller);
        clearTimeout(timer);
      }
    })();

    return { promise, abort };
  }

  private log(message: string, ...rest: unknown[]): void {
    if (this.options.log) this.options.log(message, ...rest);
  }
}

export function createLxShim(fetchImpl: typeof fetch, options?: LxShimOptions): LxShim {
  return new LxShim(fetchImpl, options);
}

// ---------- 最小 hash/编码实现（源脚本 FishAPI 使用 md5；其余为协议兼容项） ----------

function utf8Bytes(input: string): Uint8Array {
  return new TextEncoder().encode(input);
}

function bytesToUtf8(buf: Uint8Array): string {
  return new TextDecoder().decode(buf);
}

function bytesFromBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(buf: Uint8Array): string {
  let binary = '';
  for (const byte of buf) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

function bytesToHex(buf: Uint8Array): string {
  let hex = '';
  for (const byte of buf) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 纯 JS MD5（RFC 1321），Worker 环境无同步 crypto.createHash */
export function md5Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const originalLength = bytes.length;
  const bitLen = originalLength * 8;

  const paddedWords = new Uint32Array(((((originalLength + 8) >> 6) + 1) * 16));
  for (let i = 0; i < originalLength; i++) {
    paddedWords[i >> 2] |= bytes[i] << ((i % 4) * 8);
  }
  paddedWords[originalLength >> 2] |= 0x80 << ((originalLength % 4) * 8);
  paddedWords[paddedWords.length - 2] = bitLen >>> 0;
  paddedWords[paddedWords.length - 1] = Math.floor(bitLen / 4294967296) >>> 0;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  const rotl = (x: number, c: number) => ((x << c) | (x >>> (32 - c))) >>> 0;

  for (let chunk = 0; chunk < paddedWords.length; chunk += 16) {
    const M = paddedWords.subarray(chunk, chunk + 16);
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((word, index) => {
    out[index * 4] = word & 0xff;
    out[index * 4 + 1] = (word >>> 8) & 0xff;
    out[index * 4 + 2] = (word >>> 16) & 0xff;
    out[index * 4 + 3] = word >>> 24;
  });
  return toHex(out);
}

// ---------- AES-128-ECB（PKCS7）纯 JS 实现 ----------
// allinone v1.0.0 网易官方 eapi 后端（src/providers/wy.js buildWyEapi）同步调用
// utils.crypto.aesEncrypt；WebCrypto subtle 全异步且不支持 ECB，故用纯 JS 实现。
// 仅实现取链所需的 AES-128 加密方向（encrypt-only），非对称/解密不涉及。

function gf256Mul(a: number, b: number): number {
  let result = 0;
  for (let bit = 0; bit < 8; bit += 1) {
    if (b & 1) result ^= a;
    const highBit = a & 0x80;
    a = (a << 1) & 0xff;
    if (highBit) a ^= 0x1b;
    b >>= 1;
  }
  return result;
}

/** AES S-box：GF(2^8) 乘法逆元 + 仿射变换程序化生成（避免手抄 256 项表的笔误） */
const AES_SBOX = (() => {
  const sbox = new Uint8Array(256);
  // 0 无 GF(2^8) 乘法逆元：仿射变换作用于 0 得 0x63
  sbox[0] = 0x63;
  for (let value = 1; value < 256; value += 1) {
    let inverse = 0;
    for (let candidate = 1; candidate < 256; candidate += 1) {
      if (gf256Mul(value, candidate) === 1) {
        inverse = candidate;
        break;
      }
    }
    let transformed = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const bitValue =
        ((inverse >> bit) & 1) ^
        ((inverse >> ((bit + 4) % 8)) & 1) ^
        ((inverse >> ((bit + 5) % 8)) & 1) ^
        ((inverse >> ((bit + 6) % 8)) & 1) ^
        ((inverse >> ((bit + 7) % 8)) & 1) ^
        ((0x63 >> bit) & 1);
      transformed |= bitValue << bit;
    }
    sbox[value] = transformed;
  }
  return sbox;
})();

const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

/** AES-128 密钥扩展：11 组 16 字节轮密钥（rk[4c + r] = 第 c 字的 r 字节） */
function aesExpandKey128(key: Uint8Array): Uint8Array[] {
  const words = new Uint32Array(44);
  for (let i = 0; i < 4; i += 1) {
    words[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  }
  for (let i = 4; i < 44; i += 1) {
    let temp = words[i - 1];
    if (i % 4 === 0) {
      temp = ((temp << 8) | (temp >>> 24)) >>> 0; // RotWord
      temp =
        ((AES_SBOX[(temp >>> 24) & 0xff] << 24) |
          (AES_SBOX[(temp >>> 16) & 0xff] << 16) |
          (AES_SBOX[(temp >>> 8) & 0xff] << 8) |
          AES_SBOX[temp & 0xff]) >>>
        0; // SubWord
      temp = (temp ^ (AES_RCON[i / 4 - 1] << 24)) >>> 0;
    }
    words[i] = (words[i - 4] ^ temp) >>> 0;
  }
  const roundKeys: Uint8Array[] = [];
  for (let round = 0; round < 11; round += 1) {
    const rk = new Uint8Array(16);
    for (let word = 0; word < 4; word += 1) {
      const value = words[round * 4 + word];
      rk[4 * word] = (value >>> 24) & 0xff;
      rk[4 * word + 1] = (value >>> 16) & 0xff;
      rk[4 * word + 2] = (value >>> 8) & 0xff;
      rk[4 * word + 3] = value & 0xff;
    }
    roundKeys.push(rk);
  }
  return roundKeys;
}

function aesEncryptBlock(state: Uint8Array, roundKeys: Uint8Array[]): void {
  const addRoundKey = (round: number) => {
    for (let i = 0; i < 16; i++) state[i] ^= roundKeys[round][i];
  };
  const subBytes = () => {
    for (let i = 0; i < 16; i++) state[i] = AES_SBOX[state[i]];
  };
  // 行 r 循环左移 r；flat 下标 i = r + 4c
  const shiftRows = () => {
    const original = state.slice();
    for (let r = 1; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        state[r + 4 * c] = original[r + 4 * ((c + r) % 4)];
      }
    }
  };
  const mixColumns = () => {
    // 状态按 FIPS-197 列优先存放：flat[4c + r] = s[r][c]，因此矩阵第 c 列
    // 就是连续的 4 个字节 state[4c..4c+3]（移植自 Solara 的实现在此处按
    // state[c]/state[4+c]/state[8+c]/state[12+c] 取列，且第 2 行系数写成 2·a3，
    // 与 FIPS-197 不符，会让 eapi 签名恒错；此处按 FIPS-197 修正，
    // 见 tests/lx-shim.test.ts 对 Node crypto 的随机向量对拍）。
    for (let c = 0; c < 4; c++) {
      const offset = c * 4;
      const a0 = state[offset];
      const a1 = state[offset + 1];
      const a2 = state[offset + 2];
      const a3 = state[offset + 3];
      state[offset] = gf256Mul(a0, 2) ^ gf256Mul(a1, 3) ^ a2 ^ a3;
      state[offset + 1] = a0 ^ gf256Mul(a1, 2) ^ gf256Mul(a2, 3) ^ a3;
      state[offset + 2] = a0 ^ a1 ^ gf256Mul(a2, 2) ^ gf256Mul(a3, 3);
      state[offset + 3] = gf256Mul(a0, 3) ^ a1 ^ a2 ^ gf256Mul(a3, 2);
    }
  };

  addRoundKey(0);
  for (let round = 1; round <= 9; round++) {
    subBytes();
    shiftRows();
    mixColumns();
    addRoundKey(round);
  }
  subBytes();
  shiftRows();
  addRoundKey(10);
}

/** AES-128-ECB + PKCS7 填充加密（eapi 签名用；仅支持 16 字节密钥） */
export function aes128EcbEncrypt(plaintext: Uint8Array, key: Uint8Array): Uint8Array {
  if (key.length !== 16) {
    throw new Error('[LX] AES-128 密钥必须为 16 字节');
  }
  const roundKeys = aesExpandKey128(key);
  const padLength = 16 - (plaintext.length % 16);
  const padded = new Uint8Array(plaintext.length + padLength);
  padded.set(plaintext);
  padded.fill(padLength, plaintext.length);
  for (let offset = 0; offset < padded.length; offset += 16) {
    aesEncryptBlock(padded.subarray(offset, offset + 16), roundKeys);
  }
  return padded;
}

/** 垫片 utils.crypto.aesEncrypt 契约（LX 宿主签名：aesEncrypt(data, mode, key, iv)） */
function aesEcbEncryptToBytes(data: string, mode: string, key: string): Uint8Array {
  const normalizedMode = String(mode || '').toLowerCase();
  if (normalizedMode !== 'aes-128-ecb') {
    throw new Error(`[LX] 不支持的加密模式: ${mode}`);
  }
  return aes128EcbEncrypt(utf8Bytes(String(data)), utf8Bytes(String(key)));
}

/**
 * 有界响应体读取：读满 maxBytes 或流结束立即 cancel reader。
 * 返回解码文本（UTF-8 前缀解码）与实际字节数；二进制探测体仅用于 HTML/魔数判定。
 */
async function readBodyBounded(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytesRead: number }> {
  const body = response.body;
  if (!body) {
    return { text: '', bytesRead: 0 };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = value.length > maxBytes - received ? value.subarray(0, maxBytes - received) : value;
      chunks.push(take);
      received += take.length;
      if (received >= maxBytes) break;
    }
  } finally {
    try {
      reader.cancel();
    } catch {
      // 流已结束/关闭，忽略
    }
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { text: bytesToUtf8(merged), bytesRead: received };
}
