import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aes128EcbEncrypt, createLxShim, md5Hex } from '../worker/lx/lx-shim';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Node 的 AES-128-ECB（PKCS7 填充）参考实现 */
function nodeAesEcb(plain: string, key: string) {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]).toString('hex');
}

describe('AES-128-ECB（eapi 签名用）', () => {
  it('符合 FIPS-197 附录 C.1 的 AES-128 向量（含 PKCS7 填充）', () => {
    const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const plain = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const cipher = createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(false);
    const firstBlock = Buffer.concat([cipher.update(plain), cipher.final()]).toString('hex');
    expect(firstBlock).toBe('69c4e0d86a7b0430d8cdb78070b4c55a');

    // 垫片实现带 PKCS7 填充：16 字节密文再拼一个整块填充块
    const padded = aes128EcbEncrypt(new Uint8Array(plain), new Uint8Array(key));
    expect(padded.length).toBe(32);
    expect(hex(padded).slice(0, 32)).toBe(firstBlock);
  });

  it('与 Node crypto 的随机向量逐一对拍', () => {
    for (let round = 0; round < 200; round += 1) {
      const key = randomBytes(16).toString('hex');
      const plain = randomBytes(1 + (round % 47)).toString('hex');
      const mine = hex(aes128EcbEncrypt(new Uint8Array(Buffer.from(plain, 'hex')), new Uint8Array(Buffer.from(key, 'hex'))));
      const cipher = createCipheriv('aes-128-ecb', Buffer.from(key, 'hex'), null);
      cipher.setAutoPadding(true);
      const expected = Buffer.concat([cipher.update(Buffer.from(plain, 'hex')), cipher.final()]).toString('hex');
      expect(mine).toBe(expected);
    }
  });

  it('垫片的 utils.crypto.aesEncrypt 与内部实现一致', () => {
    const shim = createLxShim(fetch);
    const utils = shim.api.utils as { crypto: { aesEncrypt: (value: string, mode: string, key: string) => Uint8Array } };
    const plain = 'path-36cd479b6b5-{"ids":"[186016]"}';
    const key = 'e82ckenh8dichen8';
    expect(hex(utils.crypto.aesEncrypt(plain, 'aes-128-ecb', key))).toBe(nodeAesEcb(plain, key));
    expect(() => utils.crypto.aesEncrypt(plain, 'aes-128-cbc', key)).toThrow(/不支持的加密模式/);
  });
});

describe('MD5（eapi 签名用）', () => {
  it('与 Node crypto 一致', () => {
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5Hex('hello world')).toBe(createHash('md5').update('hello world').digest('hex'));
    const long = 'x'.repeat(1000);
    expect(md5Hex(long)).toBe(createHash('md5').update(long).digest('hex'));
  });
});

describe('lx.request 契约', () => {
  it('回调形态返回可用的中断函数，并把响应体交给回调', async () => {
    const shim = createLxShim(async () => new Response('{"code":200}', { headers: { 'content-type': 'application/json' } }));
    const response = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const abort = shim.api.request as (url: string, options: unknown, callback: (error: Error | null, response?: { statusCode: number; body: string }) => void) => unknown;
      abort('https://example.test/api', { method: 'GET' }, (error, value) => {
        if (error) reject(error);
        else resolve(value!);
      });
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"code":200}');
  });

  it('请求失败时以错误结束回调', async () => {
    const shim = createLxShim(async () => { throw new Error('network down'); });
    const error = await new Promise<Error>((resolve) => {
      const request = shim.api.request as (url: string, options: unknown, callback: (error: Error | null) => void) => unknown;
      request('https://example.test/api', { method: 'GET' }, (err) => resolve(err!));
    });
    expect(error.message).toContain('network down');
  });
});
