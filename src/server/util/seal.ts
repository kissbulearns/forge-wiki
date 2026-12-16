import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Sealing of sandbox secrets (password, security token, connected-app secret) before they are stored.
 *
 * Hybrid encryption: a fresh AES-256-GCM key per value, wrapped with RSA-OAEP (SHA-256).
 * The web process holds only the PUBLIC key: it can seal what an administrator types, but it cannot
 * open anything already stored. Only the worker, which signs in to Salesforce, reads the PRIVATE key.
 *
 * Format: "seal1:" + base64url(JSON { k: wrapped key, iv, t: tag, c: ciphertext }).
 */

export interface KeyPaths {
  publicKey: string;
  privateKey: string;
}

export function generateKeys(paths: KeyPaths): boolean {
  if (fs.existsSync(paths.publicKey) && fs.existsSync(paths.privateKey)) return false;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  fs.mkdirSync(path.dirname(paths.publicKey), { recursive: true });
  fs.mkdirSync(path.dirname(paths.privateKey), { recursive: true });
  fs.writeFileSync(paths.publicKey, publicKey.export({ type: 'spki', format: 'pem' }));
  fs.writeFileSync(paths.privateKey, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return true;
}

// Keys are cached per file, so a process that uses more than one key pair (tests, key rotation) stays correct.
const pubs = new Map<string, crypto.KeyObject>();
const privs = new Map<string, crypto.KeyObject>();

export function seal(paths: KeyPaths, plain: string): string {
  let pub = pubs.get(paths.publicKey);
  if (!pub) pubs.set(paths.publicKey, (pub = crypto.createPublicKey(fs.readFileSync(paths.publicKey))));
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const c = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const k = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  const box = { k: k.toString('base64'), iv: iv.toString('base64'), t: cipher.getAuthTag().toString('base64'), c: c.toString('base64') };
  return `seal1:${Buffer.from(JSON.stringify(box)).toString('base64url')}`;
}

export function unseal(paths: KeyPaths, sealed: string): string {
  if (!sealed.startsWith('seal1:')) throw new Error('This value is not sealed by Forge Wiki.');
  if (!fs.existsSync(paths.privateKey)) throw new Error('The sealing private key is missing on this machine. Stored connection secrets cannot be read.');
  let priv = privs.get(paths.privateKey);
  if (!priv) privs.set(paths.privateKey, (priv = crypto.createPrivateKey(fs.readFileSync(paths.privateKey))));
  const box = JSON.parse(Buffer.from(sealed.slice(6), 'base64url').toString('utf8'));
  const key = crypto.privateDecrypt({ key: priv, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(box.k, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.t, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.c, 'base64')), d.final()]).toString('utf8');
}

export const isSealed = (v: unknown): boolean => typeof v === 'string' && v.startsWith('seal1:');
