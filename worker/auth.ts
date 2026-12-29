import type { User } from '../src/types';

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (token: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))));
export const validUsername = (value: unknown): value is string => typeof value === 'string' && /^[\p{L}\p{N}_.-]{2,40}$/u.test(value);
export const validPassword = (value: unknown): value is string => typeof value === 'string' && value.length >= 12 && value.length <= 128;

export async function hash(password: string, salt = random()) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:encoder.encode(salt),iterations:600000}, key, 256);
  return salt + ':' + hex(new Uint8Array(bits));
}

export async function equal(left: string, right: string) {
  const a = await digest(left);
  const b = await digest(right);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

const tokenFrom = (request: Request) => request.headers.get('cookie')?.match(/(?:^|;\s*)session=([0-9a-f]{64})(?:;|$)/)?.[1];
const maxAge = 86400 * 7;
const cookie = (value: string, age: number) => 'session='+value+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age='+age;
export const clearCookie = cookie('',0);

export async function currentUser(request: Request, db: D1Database) {
  const token = tokenFrom(request);
  if (!token) return null;
  return db.prepare('SELECT u.id,u.username,u.role,u.enabled FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token=? AND s.expires>? AND u.enabled=1').bind(await digest(token),Date.now()).first<User>();
}

export async function signIn(db: D1Database, userId: string, passwordHash: string) {
  const token = random();
  await db.prepare('DELETE FROM sessions WHERE expires<=?').bind(Date.now()).run();
  const result = await db.prepare('INSERT INTO sessions SELECT ?,id,? FROM users WHERE id=? AND enabled=1 AND password=?').bind(await digest(token), Date.now()+maxAge*1000,userId,passwordHash).run();
  return result.meta.changes ? cookie(token,maxAge) : null;
}

export async function signOut(request: Request, db: D1Database) {
  const token = tokenFrom(request);
  if (token) await db.prepare('DELETE FROM sessions WHERE token=?').bind(await digest(token)).run();
}