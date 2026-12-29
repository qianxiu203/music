// 生成最小可用 MP3 并上传到本地 R2（通过 miniflare 直接写入 .wrangler/state）
// 简化方案：用 wrangler r2 object put 命令
import { writeFileSync } from 'node:fs';

function tinyMp3() {
  const header = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = new Uint8Array(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = new Uint8Array(417 * 40);
  for (let i = 0; i < 40; i++) frames.set(frame, i * 417);
  const mp3 = new Uint8Array(header.length + frames.length);
  mp3.set(header, 0); mp3.set(frames, header.length);
  return Buffer.from(mp3);
}

writeFileSync(new URL('./seed-audio.mp3', import.meta.url), tinyMp3());
console.log('seed-audio.mp3 written, bytes =', tinyMp3().length);
