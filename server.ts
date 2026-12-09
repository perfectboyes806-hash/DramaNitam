import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express, { type Request, type Response } from 'express';
import type * as WebPushNamespace from 'web-push';

const require = createRequire(import.meta.url);
const webpush = require('web-push') as typeof WebPushNamespace;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ADMIN_EMAIL = 'perfectboyes806@gmail.com';
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyCrKEw6MzJu01b2_63rmlSGWzvZeF-FgMk';
const PUSH_STORE_DIR = path.resolve(__dirname, '.data');
const PUSH_VAPID_FILE = path.join(PUSH_STORE_DIR, 'vapid.json');
const PUSH_SUBS_FILE = path.join(PUSH_STORE_DIR, 'push-subscriptions.json');

interface StoredPushSubscription {
  endpoint: string;
  subscription: {
    endpoint: string;
    expirationTime?: number | null;
    keys: {
      p256dh: string;
      auth: string;
    };
  };
  uid: string | null;
  deviceId: string | null;
  isAdmin: boolean;
  isStandalone: boolean;
  updatedAt: number;
}

interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  expiresAt: number;
}

const VERIFIED_TOKEN_CACHE = new Map<string, VerifiedFirebaseUser>();
const PUSH_SUBSCRIPTIONS = new Map<string, StoredPushSubscription>();

function ensurePushStoreDir(): void {
  try {
    fs.mkdirSync(PUSH_STORE_DIR, { recursive: true });
  } catch {
    // Ignore on read-only filesystems
  }
}

function loadOrCreateVapidKeys(): { publicKey: string; privateKey: string; subject: string } {
  const envPublic = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || `mailto:${ADMIN_EMAIL}`).trim() || `mailto:${ADMIN_EMAIL}`;
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject };
  }
  try {
    if (fs.existsSync(PUSH_VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PUSH_VAPID_FILE, 'utf8')) as {
        publicKey?: string;
        privateKey?: string;
      };
      if (parsed?.publicKey && parsed?.privateKey) {
        return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject };
      }
    }
  } catch {
    // Fall through to generate
  }
  const generated = webpush.generateVAPIDKeys();
  ensurePushStoreDir();
  try {
    fs.writeFileSync(PUSH_VAPID_FILE, JSON.stringify(generated, null, 2), 'utf8');
  } catch {
    // Ignore on read-only filesystems
  }
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}

function loadStoredPushSubscriptions(): void {
  try {
    if (!fs.existsSync(PUSH_SUBS_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (
        item &&
        typeof item.endpoint === 'string' &&
        item.subscription &&
        typeof item.subscription.endpoint === 'string' &&
        item.subscription.keys?.p256dh &&
        item.subscription.keys?.auth
      ) {
        PUSH_SUBSCRIPTIONS.set(item.endpoint, item as StoredPushSubscription);
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function saveStoredPushSubscriptions(): void {
  ensurePushStoreDir();
  try {
    const entries = Array.from(PUSH_SUBSCRIPTIONS.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 2000);
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(entries, null, 2), 'utf8');
  } catch {
    // Ignore write failures
  }
}

const VAPID_KEYS = loadOrCreateVapidKeys();
webpush.setVapidDetails(VAPID_KEYS.subject, VAPID_KEYS.publicKey, VAPID_KEYS.privateKey);
loadStoredPushSubscriptions();

async function verifyFirebaseUserToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  const clean = String(idToken || '').trim();
  if (!clean || clean.length > 8192) return null;

  const cached = VERIFIED_TOKEN_CACHE.get(clean);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: clean }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    };
    const u = data?.users?.[0];
    if (!u?.localId || !u?.email) return null;
    const verified: VerifiedFirebaseUser = {
      uid: String(u.localId),
      email: String(u.email),
      emailVerified: Boolean(u.emailVerified),
      expiresAt: Date.now() + 60_000,
    };
    if (VERIFIED_TOKEN_CACHE.size > 500) {
      VERIFIED_TOKEN_CACHE.clear();
    }
    VERIFIED_TOKEN_CACHE.set(clean, verified);
    return verified;
  } catch {
    return null;
  }
}

function isVerifiedAdminUser(user: VerifiedFirebaseUser | null): boolean {
  return Boolean(
    user &&
    user.emailVerified &&
    user.email.trim().toLowerCase() === ADMIN_EMAIL.toLowerCase()
  );
}

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_TERABOX_HOSTS = new Set<string>([
  'terabox.com',
  'www.terabox.com',
  'dm.terabox.com',
  '1024terabox.com',
  'www.1024terabox.com',
  'dm.1024terabox.com',
  'teraboxapp.com',
  'www.teraboxapp.com',
  'terabox.app',
  'www.terabox.app',
  'teraboxlink.com',
  'www.teraboxlink.com',
  'terasharelink.com',
  'www.terasharelink.com',
  'freeterabox.com',
  'www.freeterabox.com',
  'mirrobox.com',
  'www.mirrobox.com',
  'nephobox.com',
  'www.nephobox.com',
  '4funbox.com',
  'www.4funbox.com',
  'momerybox.com',
  'www.momerybox.com',
  'tibibox.com',
  'www.tibibox.com',
  'teraboxshare.com',
  'www.teraboxshare.com',
  '1024tera.com',
  'www.1024tera.com',
  'dm.1024tera.com',
  'dubox.com',
  'www.dubox.com',
  'teraboxurl.com',
  'www.teraboxurl.com',
  'teraboxurl1.com',
  'www.teraboxurl1.com',
]);

const API_HOST_CANDIDATES = [
  'dm.terabox.com',
  'dm.1024terabox.com',
  'www.1024terabox.com',
  'www.terabox.com',
  'www.1024tera.com',
];
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ts|m3u8)(\?|$)/i;

const TERABOX_STREAM_HMAC_KEY = 'iuuPc64E4Fhn0rTXEzrnbLph0o5qyEEa';

interface TeraBoxVideoFileItem {
  fsId: string;
  filename: string;
  size: number;
}

interface CachedStreamEntry {
  sourceUrl: string;
  fid: string;
  targetUrl: string;
  cookieHeader: string;
  referer: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: number;
}

interface CachedHlsEntry {
  sourceUrl: string;
  fid: string;
  playlistText: string;
  segmentUrls: string[];
  cookieHeader: string;
  referer: string;
  createdAt: number;
}

interface CachedResolveEntry {
  payload: ResolvedTeraBoxPayload;
  expiresAt: number;
}

interface CachedSegmentEntry {
  buffer: Buffer;
  contentType: string;
  createdAt: number;
}

const STREAM_CACHE = new Map<string, CachedStreamEntry>();
const HLS_CACHE = new Map<string, CachedHlsEntry>();
const RESOLVE_CACHE = new Map<string, CachedResolveEntry>();
const RESOLVE_INFLIGHT = new Map<string, Promise<ResolvedTeraBoxPayload>>();
const DNS_PUBLIC_HOST_CACHE = new Map<string, number>();
const SEG_PREFETCH_CACHE = new Map<string, CachedSegmentEntry>();
const SEG_PREFETCH_INFLIGHT = new Map<string, Promise<CachedSegmentEntry | null>>();

const STREAM_TTL_MS = 4 * 60 * 60 * 1000;
const RESOLVE_STREAM_TTL_MS = 15 * 60 * 1000;
const RESOLVE_EMBED_TTL_MS = 90 * 1000;
const DNS_TTL_MS = 5 * 60 * 1000;
const SEG_PREFETCH_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_SIZE = 200;
const MAX_SEG_PREFETCH_ITEMS = 24;
const MAX_SEG_PREFETCH_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_SEG_CACHE_BYTES = 4 * 1024 * 1024;
const STREAM_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;

function pruneCaches(): void {
  const now = Date.now();
  for (const [id, entry] of STREAM_CACHE.entries()) {
    if (now - entry.createdAt > STREAM_TTL_MS) {
      STREAM_CACHE.delete(id);
    }
  }
  while (STREAM_CACHE.size > MAX_CACHE_SIZE) {
    const oldestKey = STREAM_CACHE.keys().next().value;
    if (!oldestKey) break;
    STREAM_CACHE.delete(oldestKey);
  }

  for (const [id, entry] of HLS_CACHE.entries()) {
    if (now - entry.createdAt > STREAM_TTL_MS) {
      HLS_CACHE.delete(id);
    }
  }
  while (HLS_CACHE.size > MAX_CACHE_SIZE) {
    const oldestKey = HLS_CACHE.keys().next().value;
    if (!oldestKey) break;
    HLS_CACHE.delete(oldestKey);
  }

  for (const [key, entry] of RESOLVE_CACHE.entries()) {
    if (now > entry.expiresAt) {
      RESOLVE_CACHE.delete(key);
    }
  }
  while (RESOLVE_CACHE.size > MAX_CACHE_SIZE) {
    const oldestKey = RESOLVE_CACHE.keys().next().value;
    if (!oldestKey) break;
    RESOLVE_CACHE.delete(oldestKey);
  }

  for (const [host, exp] of DNS_PUBLIC_HOST_CACHE.entries()) {
    if (now > exp) {
      DNS_PUBLIC_HOST_CACHE.delete(host);
    }
  }
  while (DNS_PUBLIC_HOST_CACHE.size > 500) {
    const oldestKey = DNS_PUBLIC_HOST_CACHE.keys().next().value;
    if (!oldestKey) break;
    DNS_PUBLIC_HOST_CACHE.delete(oldestKey);
  }

  for (const [segKey, seg] of SEG_PREFETCH_CACHE.entries()) {
    if (now - seg.createdAt > SEG_PREFETCH_TTL_MS) {
      SEG_PREFETCH_CACHE.delete(segKey);
    }
  }
  let totalSegBytes = 0;
  for (const seg of SEG_PREFETCH_CACHE.values()) {
    totalSegBytes += seg.buffer.length;
  }
  while (SEG_PREFETCH_CACHE.size > MAX_SEG_PREFETCH_ITEMS || totalSegBytes > MAX_SEG_PREFETCH_TOTAL_BYTES) {
    const oldestKey = SEG_PREFETCH_CACHE.keys().next().value;
    if (!oldestKey) break;
    const removed = SEG_PREFETCH_CACHE.get(oldestKey);
    SEG_PREFETCH_CACHE.delete(oldestKey);
    if (removed) totalSegBytes -= removed.buffer.length;
  }
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, '');
  const version = net.isIP(normalized);
  if (version === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    const lower = normalized.toLowerCase();
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80:')
    );
  }
  return true;
}

function isAllowedTeraBoxHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || net.isIP(host) !== 0) return false;
  if (ALLOWED_TERABOX_HOSTS.has(host)) return true;
  for (const allowed of ALLOWED_TERABOX_HOSTS) {
    if (!allowed.startsWith('www.') && !allowed.startsWith('dm.') && host.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

async function assertPublicHttpUrl(rawUrl: string, requireTeraBoxHost: boolean): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP/HTTPS URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not permitted.');
  }
  if (requireTeraBoxHost && !isAllowedTeraBoxHostname(host)) {
    throw new Error('URL host is not a supported cloud video domain.');
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateOrLoopbackIp(host)) {
      throw new Error('Private IP addresses are not permitted.');
    }
    return parsed;
  }

  const cachedExp = DNS_PUBLIC_HOST_CACHE.get(host);
  if (cachedExp && Date.now() < cachedExp) {
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Unable to resolve target hostname.');
  }
  for (const rec of records) {
    if (isPrivateOrLoopbackIp(rec.address)) {
      DNS_PUBLIC_HOST_CACHE.delete(host);
      throw new Error('Target host resolves to a non-public IP address.');
    }
  }
  DNS_PUBLIC_HOST_CACHE.set(host, Date.now() + DNS_TTL_MS);
  return parsed;
}

async function safeFetch(
  initialUrl: string,
  options: RequestInit & { maxRedirects?: number; requireTeraBoxHost?: boolean; timeoutMs?: number } = {}
): Promise<{ response: globalThis.Response; finalUrl: string; setCookies: string[] }> {
  const maxRedirects = options.maxRedirects ?? 6;
  const requireTeraBoxHost = options.requireTeraBoxHost ?? false;
  const timeoutMs = options.timeoutMs ?? 15000;
  let currentUrl = initialUrl;
  const collectedCookies: string[] = [];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertPublicHttpUrl(currentUrl, requireTeraBoxHost);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res: globalThis.Response;
    try {
      res = await fetch(validated.toString(), {
        ...options,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const headersWithSetCookie = res.headers as unknown as { getSetCookie?: () => string[] };
    const rawSetCookies =
      typeof headersWithSetCookie.getSetCookie === 'function'
        ? headersWithSetCookie.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie') as string]
          : [];
    for (const c of rawSetCookies) {
      const pair = c.split(';')[0]?.trim();
      if (pair) collectedCookies.push(pair);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) {
        return { response: res, finalUrl: validated.toString(), setCookies: collectedCookies };
      }
      await res.body?.cancel().catch(() => {});
      currentUrl = new URL(loc, validated).toString();
      continue;
    }

    return { response: res, finalUrl: validated.toString(), setCookies: collectedCookies };
  }

  throw new Error('Too many redirects while contacting upstream video source.');
}

function mergeCookieStrings(...parts: Array<string | string[] | undefined>): string {
  const jar = new Map<string, string>();
  for (const part of parts) {
    if (!part) continue;
    const chunks = Array.isArray(part) ? part : part.split(';');
    for (const chunk of chunks) {
      const idx = chunk.indexOf('=');
      if (idx <= 0) continue;
      const name = chunk.slice(0, idx).trim();
      const val = chunk.slice(idx + 1).trim();
      if (name) jar.set(name, val);
    }
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function getCookieValue(cookieHeader: string, cookieName: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === cookieName) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return '';
}

function computeTeraBoxStreamSign(
  clientType: number,
  channel: string,
  browserId: string,
  timestampSec: number
): string {
  return crypto
    .createHmac('sha1', TERABOX_STREAM_HMAC_KEY)
    .update(`${clientType}${channel}${browserId}${timestampSec}`)
    .digest('hex');
}

function stripLeadingSharePrefix(key: string): string {
  return key.startsWith('1') && key.length > 8 ? key.slice(1) : key;
}

function extractTeraBoxKey(parsed: URL): {
  shortUrl: string;
  rawKey: string;
  embedSurl: string;
  canonicalHost: string;
  pwd: string;
  targetFid: string;
} | null {
  const pathMatch = parsed.pathname.match(/\/s\/([A-Za-z0-9_-]+)/);
  const querySurl = parsed.searchParams.get('surl')?.trim() || '';
  const queryShort = parsed.searchParams.get('shorturl')?.trim() || '';
  const pwd = parsed.searchParams.get('pwd')?.trim() || '';
  const targetFid = (
    parsed.searchParams.get('fid') ||
    parsed.searchParams.get('fsid') ||
    parsed.searchParams.get('fs_id') ||
    ''
  ).replace(/[^0-9]/g, '');

  let rawKey = pathMatch?.[1] || queryShort || querySurl;
  if (!rawKey) return null;

  rawKey = rawKey.replace(/[^A-Za-z0-9_-]/g, '');
  if (!rawKey) return null;

  const shortUrl = rawKey.startsWith('1') ? rawKey : `1${rawKey}`;
  const embedSurl = stripLeadingSharePrefix(rawKey);

  const host = parsed.hostname.toLowerCase();
  const canonicalHost =
    host.includes('1024terabox')
      ? 'www.1024terabox.com'
      : host.includes('terabox.com')
        ? 'www.terabox.com'
        : 'www.1024terabox.com';

  return { shortUrl, rawKey, embedSurl, canonicalHost, pwd, targetFid };
}

function extractJsTokenFromHtml(html: string): string | null {
  const directFnMatch = html.match(/fn%28%22([A-Fa-f0-9]{20,})%22%29|fn\(["']([A-Fa-f0-9]{20,})["']\)/);
  if (directFnMatch) {
    return directFnMatch[1] || directFnMatch[2] || null;
  }

  const patterns = [
    /decodeURIComponent\([`'"]([^`'"]+)[`'"]\)/,
    /window\.jsToken\s*=\s*[`'"]([^`'"]+)[`'"]/,
    /jsToken["']?\s*[:=]\s*[`'"]([A-Za-z0-9_-]{20,})[`'"]/,
    /"jsToken"\s*:\s*"([^"]+)"/,
  ];
  for (const re of patterns) {
    const match = html.match(re);
    if (match?.[1]) {
      const candidate = match[1].trim();
      if (/^[A-Za-z0-9_-]{16,}$/.test(candidate)) return candidate;
      try {
        const decoded = decodeURIComponent(candidate);
        const inner = decoded.match(/fn\(["']([A-Za-z0-9_-]{16,})["']\)/);
        if (inner?.[1]) return inner[1];
      } catch {
        // ignore decode error
      }
    }
  }
  return null;
}

function extractPcfTokenFromHtml(html: string): string {
  const match = html.match(/"pcftoken"\s*:\s*"([^"]+)"/) || html.match(/pcftoken=([A-Za-z0-9_-]+)/);
  return match?.[1] || '';
}

function extractLogIdFromHtml(html: string): string {
  const match = html.match(/dp-logid=([0-9]+)/) || html.match(/"logid"\s*:\s*"?([0-9]+)"?/);
  return match?.[1] || `${Date.now()}0001`;
}

interface ShareFileCandidate {
  filename: string;
  size: number;
  dlink?: string;
  fsId?: string;
  isDir?: boolean;
  path?: string;
  category?: number;
}

function mapApiFileList(rawList: Array<Record<string, unknown>>): ShareFileCandidate[] {
  return rawList.map((item) => ({
    filename: String(item.server_filename || item.filename || 'episode.mp4'),
    size: Number(item.size || 0),
    dlink: typeof item.dlink === 'string' ? item.dlink : undefined,
    fsId: item.fs_id !== undefined ? String(item.fs_id) : undefined,
    isDir: Number(item.isdir) === 1,
    path: typeof item.path === 'string' ? item.path : undefined,
    category: typeof item.category === 'number' ? item.category : undefined,
  }));
}

function getAllVideoFiles(items: ShareFileCandidate[]): ShareFileCandidate[] {
  const files = items.filter((item) => !item.isDir && item.fsId);
  const videos = files.filter(
    (item) => VIDEO_EXT_RE.test(item.filename) || item.category === 1
  );
  const pool = videos.length > 0 ? videos : files;
  return [...pool].sort((a, b) =>
    a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function pickBestVideoFile(items: ShareFileCandidate[], preferredFid = ''): ShareFileCandidate | null {
  const files = items.filter((item) => !item.isDir);
  if (files.length === 0) return null;

  if (preferredFid) {
    const exact = files.find((item) => item.fsId === preferredFid);
    if (exact) return exact;
  }

  const orderedVideos = getAllVideoFiles(items);
  if (orderedVideos.length > 0) {
    return orderedVideos[0] || null;
  }

  const pool = [...files].sort((a, b) => (b.size || 0) - (a.size || 0));
  return pool[0] || null;
}

function guessMimeType(filename: string, upstreamContentType: string | null): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (
    upstreamContentType &&
    upstreamContentType.toLowerCase().startsWith('video/')
  ) {
    return upstreamContentType;
  }
  return 'video/mp4';
}

function rewriteHlsPlaylist(
  rawM3u8: string,
  baseUrl: string,
  streamId: string
): { playlistText: string; segmentUrls: string[]; totalDurationSec: number } {
  const segmentUrls: string[] = [];
  const base = new URL(baseUrl);
  const lines = rawM3u8.split(/\r?\n/);
  let totalDurationSec = 0;

  const rewrittenLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    const extInfMatch = trimmed.match(/^#EXTINF:([\d.]+)/);
    if (extInfMatch?.[1]) {
      const dur = Number(extInfMatch[1]);
      if (Number.isFinite(dur) && dur > 0) {
        totalDurationSec += dur;
      }
    }

    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_full, uri: string) => {
        const abs = new URL(uri, base).toString();
        const idx = segmentUrls.push(abs) - 1;
        return `URI="/api/terabox/hls-seg/${streamId}/${idx}"`;
      });
    }

    const abs = new URL(trimmed, base).toString();
    const idx = segmentUrls.push(abs) - 1;
    return `/api/terabox/hls-seg/${streamId}/${idx}`;
  });

  return {
    playlistText: rewrittenLines.join('\n'),
    segmentUrls,
    totalDurationSec,
  };
}

function buildEmbedUrls(
  host: string,
  altHost: string,
  surl: string,
  pwd: string,
  uk = '',
  fid = ''
): { embedUrl: string; altEmbedUrl: string; webPlayerUrl: string } {
  const pwdQuery = pwd ? `&pwd=${encodeURIComponent(pwd)}` : '';
  const metaQuery =
    (uk ? `&uk=${encodeURIComponent(uk)}` : '') +
    (fid ? `&fid=${encodeURIComponent(fid)}` : '');

  return {
    embedUrl: `https://${host}/sharing/embed?surl=${encodeURIComponent(surl)}&autoplay=true&resolution=720${metaQuery}${pwdQuery}`,
    altEmbedUrl: `https://${altHost}/sharing/embed?surl=${encodeURIComponent(surl)}&autoplay=true&resolution=720${metaQuery}${pwdQuery}`,
    webPlayerUrl: `https://${host}/sharing/link?surl=${encodeURIComponent(surl)}${pwdQuery}`,
  };
}

type ResolvedTeraBoxPayload =
  | {
      mode: 'stream';
      streamUrl: string;
      embedUrl: string;
      altEmbedUrl: string;
      webPlayerUrl: string;
      shareUrl: string;
      title: string;
      activeFid: string;
      files: TeraBoxVideoFileItem[];
      _internal?: { cacheId: string };
    }
  | {
      mode: 'hls';
      hlsUrl: string;
      embedUrl: string;
      altEmbedUrl: string;
      webPlayerUrl: string;
      shareUrl: string;
      title: string;
      activeFid: string;
      files: TeraBoxVideoFileItem[];
      _internal?: { cacheId: string };
    }
  | {
      mode: 'embed';
      embedUrl: string;
      altEmbedUrl: string;
      webPlayerUrl: string;
      shareUrl: string;
      title: string;
      activeFid: string;
      files: TeraBoxVideoFileItem[];
    };

function extractVariantPlaylistUrls(masterM3u8: string, baseUrl: string): string[] {
  const base = new URL(baseUrl);
  const lines = masterM3u8.split(/\r?\n/);
  const variants: Array<{ url: string; bandwidth: number }> = [];
  let pendingBandwidth = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      pendingBandwidth = bwMatch?.[1] ? Number(bwMatch[1]) || 0 : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      variants.push({ url: new URL(line, base).toString(), bandwidth: pendingBandwidth });
    } catch {
      // ignore invalid URI
    }
    pendingBandwidth = 0;
  }

  return variants.sort((a, b) => b.bandwidth - a.bandwidth).map((v) => v.url);
}

async function resolveTeraBoxDirectStream(
  rawUrl: string,
  explicitFid = '',
  bypassCache = false
): Promise<ResolvedTeraBoxPayload> {
  const normalizedInput = rawUrl.trim();
  const cleanFid = explicitFid.replace(/[^0-9]/g, '');
  const cacheKey = `${normalizedInput}::${cleanFid}`;

  pruneCaches();
  if (!bypassCache) {
    const cached = RESOLVE_CACHE.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      const p = cached.payload;
      const cacheStillWarm =
        (p.mode === 'stream' && p._internal?.cacheId && STREAM_CACHE.has(p._internal.cacheId)) ||
        (p.mode === 'hls' && p._internal?.cacheId && HLS_CACHE.has(p._internal.cacheId)) ||
        p.mode === 'embed';
      if (cacheStillWarm) {
        return p;
      }
      RESOLVE_CACHE.delete(cacheKey);
    }

    const inflight = RESOLVE_INFLIGHT.get(cacheKey);
    if (inflight) {
      return inflight;
    }
  }

  const task = resolveTeraBoxDirectStreamUncached(normalizedInput, cleanFid).then((result) => {
    pruneCaches();
    const ttl = result.mode === 'embed' ? RESOLVE_EMBED_TTL_MS : RESOLVE_STREAM_TTL_MS;
    RESOLVE_CACHE.set(cacheKey, { payload: result, expiresAt: Date.now() + ttl });
    return result;
  });

  if (!bypassCache) {
    RESOLVE_INFLIGHT.set(cacheKey, task);
  }
  try {
    return await task;
  } finally {
    if (RESOLVE_INFLIGHT.get(cacheKey) === task) {
      RESOLVE_INFLIGHT.delete(cacheKey);
    }
  }
}

async function resolveTeraBoxDirectStreamUncached(
  rawUrl: string,
  explicitFid = ''
): Promise<ResolvedTeraBoxPayload> {
  const validatedInput = await assertPublicHttpUrl(rawUrl, true);
  let keyInfo = extractTeraBoxKey(validatedInput);
  if (!keyInfo) {
    throw new Error('Could not find a valid TeraBox share key (/s/... or ?surl=...) in this link.');
  }

  const envNdus = (process.env.TERABOX_NDUS || '').trim();
  const baseCookie = envNdus ? `ndus=${envNdus}` : '';

  let cookieHeader = baseCookie;
  const hostCookies = new Map<string, string>();
  let jsToken = '';
  let pcfToken = '';
  let dpLogId = `${Date.now()}0001`;
  let pageFinalUrl = validatedInput.toString();

  const deadlineAt = Date.now() + 18000;

  // Step 1 + Step 2 in parallel: gather redirect keyInfo, browserid cookie, jsToken, and pcftoken quickly
  const initialTargets = [
    validatedInput.toString(),
    `https://www.1024terabox.com/sharing/embed?surl=${encodeURIComponent(keyInfo.embedSurl)}`,
    `https://www.terabox.com/sharing/embed?surl=${encodeURIComponent(keyInfo.embedSurl)}`,
  ];

  const initResults = await Promise.allSettled(
    Array.from(new Set(initialTargets)).map(async (targetUrl, idx) => {
      const pf = await safeFetch(targetUrl, {
        method: 'GET',
        requireTeraBoxHost: true,
        timeoutMs: 3800,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(baseCookie ? { Cookie: baseCookie } : {}),
        },
      });
      const html = await pf.response.text();
      return { pf, html, isPrimary: idx === 0 };
    })
  );

  for (const res of initResults) {
    if (res.status !== 'fulfilled') continue;
    const { pf, html, isPrimary } = res.value;
    try {
      const pfHost = new URL(pf.finalUrl).hostname.toLowerCase();
      const hostJar = mergeCookieStrings(hostCookies.get(pfHost), baseCookie, pf.setCookies);
      hostCookies.set(pfHost, hostJar);
      cookieHeader = mergeCookieStrings(cookieHeader, pf.setCookies);
      if (isPrimary) {
        pageFinalUrl = pf.finalUrl;
        const redirectedKey = extractTeraBoxKey(new URL(pf.finalUrl));
        if (redirectedKey) keyInfo = redirectedKey;
      }
      jsToken = extractJsTokenFromHtml(html) || jsToken;
      pcfToken = extractPcfTokenFromHtml(html) || pcfToken;
      dpLogId = extractLogIdFromHtml(html) || dpLogId;
    } catch {
      // ignore malformed URL
    }
  }

  const { shortUrl, rawKey, embedSurl, canonicalHost, pwd } = keyInfo;
  const targetFid = (explicitFid || keyInfo.targetFid || '').replace(/[^0-9]/g, '');
  const altHost = canonicalHost === 'www.1024terabox.com' ? 'www.terabox.com' : 'www.1024terabox.com';
  const shareUrl = `https://${canonicalHost}/s/${shortUrl}`;
  const defaultEmbeds = buildEmbedUrls(canonicalHost, altHost, embedSurl, pwd);

  if (pwd && Date.now() < deadlineAt) {
    await Promise.allSettled(
      ['dm.terabox.com', canonicalHost].map(async (vHost) => {
        const activeJar = hostCookies.get(vHost) || cookieHeader;
        const verifyUrl = `https://${vHost}/share/verify?surl=${encodeURIComponent(embedSurl)}&app_id=250528&web=1&channel=dubox&clienttype=0&jsToken=${encodeURIComponent(jsToken)}&pcftoken=${encodeURIComponent(pcfToken)}`;
        const verifyRes = await safeFetch(verifyUrl, {
          method: 'POST',
          requireTeraBoxHost: true,
          timeoutMs: 3500,
          headers: {
            'User-Agent': BROWSER_UA,
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: pageFinalUrl,
            ...(activeJar ? { Cookie: activeJar } : {}),
          },
          body: new URLSearchParams({ pwd, vcode: '', vcode_str: '' }).toString(),
        });
        await verifyRes.response.text().catch(() => '');
        cookieHeader = mergeCookieStrings(cookieHeader, verifyRes.setCookies);
        hostCookies.set(vHost, mergeCookieStrings(activeJar, verifyRes.setCookies));
      })
    );
  }

  const hostsToTry = Array.from(
    new Set([canonicalHost, 'www.1024terabox.com', 'dm.1024terabox.com', 'dm.terabox.com', ...API_HOST_CANDIDATES])
  );
  const shortKeysToTry = Array.from(new Set([shortUrl, rawKey, embedSurl]));

  let discoveredEmbeds = defaultEmbeds;
  let discoveredTitle = 'TeraBox Video';
  let discoveredFiles: TeraBoxVideoFileItem[] = [];
  let discoveredActiveFid = targetFid;

  for (const host of hostsToTry) {
    if (Date.now() > deadlineAt) break;
    const hostCookie =
      host === 'dm.terabox.com'
        ? hostCookies.get('www.terabox.com') || cookieHeader
        : host === 'dm.1024terabox.com'
          ? hostCookies.get('www.1024terabox.com') || cookieHeader
          : hostCookies.get(host) || cookieHeader;

    for (const activeShortKey of shortKeysToTry) {
      if (Date.now() > deadlineAt) break;
      try {
        const commonBase =
          `app_id=250528&web=1&channel=dubox&clienttype=0` +
          `&dp-logid=${encodeURIComponent(dpLogId)}` +
          `&jsToken=${encodeURIComponent(jsToken)}` +
          `&pcftoken=${encodeURIComponent(pcfToken)}`;

        const listShortKey = stripLeadingSharePrefix(activeShortKey);
        const listUrl = `https://${host}/share/list?${commonBase}&shorturl=${encodeURIComponent(listShortKey)}&root=1&page=1&num=100&order=name`;
        const infoUrl = `https://${host}/api/shorturlinfo?${commonBase}&shorturl=${encodeURIComponent(activeShortKey)}&root=1`;

        let shareId = '';
        let uk = '';
        let infoSign = '';
        let infoTimestamp = '';
        let foundItems: ShareFileCandidate[] = [];
        let gotVerifyChallenge = false;
        let shareNotFound = false;

        // Fetch share/list and shorturlinfo in parallel to save a full round trip
        const apiResponses = await Promise.allSettled(
          [listUrl, infoUrl].map(async (apiUrl) => {
            const apiRes = await safeFetch(apiUrl, {
              method: 'GET',
              requireTeraBoxHost: true,
              timeoutMs: 3800,
              headers: {
                'User-Agent': BROWSER_UA,
                Accept: 'application/json, text/plain, */*',
                Referer: `https://${host.startsWith('dm.') ? 'www.' + host.slice(3) : host}/`,
                ...(hostCookie ? { Cookie: hostCookie } : {}),
              },
            });
            const text = await apiRes.response.text();
            return JSON.parse(text) as Record<string, unknown>;
          })
        );

        for (const r of apiResponses) {
          if (r.status !== 'fulfilled' || !r.value) continue;
          const data = r.value;
          if (Number(data.errno) === 0) {
            shareId = String(data.shareid || data.share_id || shareId || '');
            uk = String(data.uk_str || data.uk || uk || '');
            infoSign = String(data.sign || infoSign || '');
            infoTimestamp = String(data.timestamp || infoTimestamp || '');
            if (Array.isArray(data.list) && data.list.length > 0) {
              const mapped = mapApiFileList(data.list as Array<Record<string, unknown>>);
              if (foundItems.length === 0) {
                foundItems = mapped;
              } else {
                foundItems = foundItems.map((prev, idx) => ({
                  ...prev,
                  dlink: prev.dlink || mapped[idx]?.dlink,
                  fsId: prev.fsId || mapped[idx]?.fsId,
                }));
              }
            }
          } else if (Number(data.errno) === 400141) {
            gotVerifyChallenge = true;
          } else if (Number(data.errno) === 105 || Number(data.errno) === -9) {
            shareNotFound = true;
          }
        }

        if (gotVerifyChallenge && foundItems.length === 0) {
          break;
        }
        if (shareNotFound && foundItems.length === 0 && !shareId) {
          if (activeShortKey === shortKeysToTry[shortKeysToTry.length - 1]) {
            return {
              mode: 'embed',
              ...discoveredEmbeds,
              shareUrl,
              title: discoveredTitle,
              activeFid: discoveredActiveFid,
              files: discoveredFiles,
            };
          }
          continue;
        }

        // Collect video files across root & nested directories (up to depth 2)
        const allCollectedItems: ShareFileCandidate[] = [...foundItems];
        const pendingDirs = foundItems.filter((i) => i.isDir && i.path).slice(0, 5);
        for (let depth = 0; depth < 2 && pendingDirs.length > 0 && Date.now() < deadlineAt; depth += 1) {
          const nextDirs: ShareFileCandidate[] = [];
          const dirResults = await Promise.allSettled(
            pendingDirs
              .filter((d) => Boolean(d.path))
              .map(async (dirItem) => {
                const dirUrl =
                  `https://${host}/share/list?app_id=250528&web=1&channel=dubox&clienttype=0` +
                  `&dp-logid=${encodeURIComponent(dpLogId)}` +
                  `&jsToken=${encodeURIComponent(jsToken)}` +
                  `&pcftoken=${encodeURIComponent(pcfToken)}` +
                  `&shorturl=${encodeURIComponent(activeShortKey)}` +
                  `&dir=${encodeURIComponent(dirItem.path || '')}&root=0&page=1&num=100`;
                const dirRes = await safeFetch(dirUrl, {
                  method: 'GET',
                  requireTeraBoxHost: true,
                  timeoutMs: 3800,
                  headers: {
                    'User-Agent': BROWSER_UA,
                    Accept: 'application/json, text/plain, */*',
                    Referer: pageFinalUrl,
                    ...(hostCookie ? { Cookie: hostCookie } : {}),
                  },
                });
                const dirText = await dirRes.response.text();
                return JSON.parse(dirText) as Record<string, unknown>;
              })
          );
          for (const dirOutcome of dirResults) {
            if (dirOutcome.status !== 'fulfilled') continue;
            const dirJson = dirOutcome.value;
            if (Number(dirJson.errno) === 0 && Array.isArray(dirJson.list)) {
              const subItems = mapApiFileList(dirJson.list as Array<Record<string, unknown>>);
              allCollectedItems.push(...subItems);
              for (const sub of subItems) {
                if (sub.isDir && sub.path && nextDirs.length < 5) {
                  nextDirs.push(sub);
                }
              }
            }
          }
          pendingDirs.splice(0, pendingDirs.length, ...nextDirs);
        }

        const orderedVideos = getAllVideoFiles(allCollectedItems);
        if (orderedVideos.length > 0) {
          discoveredFiles = orderedVideos.map((v) => ({
            fsId: String(v.fsId),
            filename: v.filename,
            size: v.size,
          }));
        }

        const candidate = pickBestVideoFile(allCollectedItems, targetFid);
        if (candidate) {
          discoveredTitle = candidate.filename || discoveredTitle;
          discoveredActiveFid = candidate.fsId || discoveredActiveFid;
          const exactEmbedSurl = stripLeadingSharePrefix(activeShortKey);
          discoveredEmbeds = buildEmbedUrls(
            canonicalHost,
            altHost,
            exactEmbedSurl,
            pwd,
            uk,
            candidate.fsId || ''
          );
        }

        // Strategy A1/A2: Direct dlink (full original file, fastest seek & zero duration cap)
        let dlinkCandidate = candidate?.dlink || '';
        if (!dlinkCandidate && candidate?.fsId && shareId && uk && infoSign && infoTimestamp && Date.now() < deadlineAt) {
          const dlHostCandidates = Array.from(new Set([host, 'dm.terabox.com', 'www.1024terabox.com']));
          const dlResults = await Promise.allSettled(
            dlHostCandidates.map(async (dlHost) => {
              const dlCookie =
                dlHost === 'dm.terabox.com'
                  ? hostCookies.get('www.terabox.com') || cookieHeader
                  : hostCookies.get(dlHost) || cookieHeader;
              const dlUrl =
                `https://${dlHost}/share/download?app_id=250528&web=1&channel=dubox&clienttype=0` +
                `&dp-logid=${encodeURIComponent(dpLogId)}` +
                `&jsToken=${encodeURIComponent(jsToken)}` +
                `&pcftoken=${encodeURIComponent(pcfToken)}` +
                `&shareid=${encodeURIComponent(shareId)}` +
                `&sign=${encodeURIComponent(infoSign)}` +
                `&timestamp=${encodeURIComponent(infoTimestamp)}` +
                `&scene=purchased_list&bdstoken=`;

              const dlRes = await safeFetch(dlUrl, {
                method: 'POST',
                requireTeraBoxHost: true,
                timeoutMs: 3200,
                headers: {
                  'User-Agent': BROWSER_UA,
                  'Content-Type': 'application/x-www-form-urlencoded',
                  Accept: 'application/json, text/plain, */*',
                  Referer: `https://${dlHost === 'dm.terabox.com' ? 'www.terabox.com' : dlHost}/`,
                  ...(dlCookie ? { Cookie: dlCookie } : {}),
                },
                body: new URLSearchParams({
                  product: 'share',
                  nozip: '0',
                  fid_list: `[${candidate.fsId}]`,
                  uk,
                  primaryid: shareId,
                }).toString(),
              });
              const dlText = await dlRes.response.text();
              const dlJson = JSON.parse(dlText) as Record<string, unknown>;
              if (Number(dlJson.errno) === 0 && typeof dlJson.dlink === 'string' && dlJson.dlink) {
                return dlJson.dlink;
              }
              return '';
            })
          );
          for (const dlOutcome of dlResults) {
            if (dlOutcome.status === 'fulfilled' && dlOutcome.value) {
              dlinkCandidate = dlOutcome.value;
              break;
            }
          }
        }

        if (candidate && dlinkCandidate && Date.now() < deadlineAt) {
          for (const probeRange of ['bytes=0-1023', undefined]) {
            try {
              const probe = await safeFetch(dlinkCandidate, {
                method: 'GET',
                requireTeraBoxHost: false,
                timeoutMs: 4000,
                headers: {
                  'User-Agent': BROWSER_UA,
                  Referer: `https://${host.startsWith('dm.') ? 'www.' + host.slice(3) : host}/`,
                  ...(probeRange ? { Range: probeRange } : {}),
                  ...(hostCookie ? { Cookie: hostCookie } : {}),
                },
              });
              const ct = (probe.response.headers.get('content-type') || '').toLowerCase();
              const cr = probe.response.headers.get('content-range') || '';
              const totalMatch = cr.match(/\/(\d+)$/);
              const probedTotalSize = totalMatch?.[1] ? Number(totalMatch[1]) : candidate.size;
              await probe.response.body?.cancel().catch(() => {});

              if ((probe.response.status === 200 || probe.response.status === 206) && !ct.includes('text/html')) {
                pruneCaches();
                const streamId = crypto.randomUUID();
                STREAM_CACHE.set(streamId, {
                  sourceUrl: rawUrl,
                  fid: candidate.fsId || targetFid,
                  targetUrl: probe.finalUrl,
                  cookieHeader: hostCookie,
                  referer: `https://${host.startsWith('dm.') ? 'www.' + host.slice(3) : host}/`,
                  filename: candidate.filename,
                  mimeType: guessMimeType(candidate.filename, ct),
                  size: Number.isFinite(probedTotalSize) && probedTotalSize > 0 ? probedTotalSize : candidate.size,
                  createdAt: Date.now(),
                });
                return {
                  mode: 'stream',
                  streamUrl: `/api/terabox/stream/${streamId}`,
                  ...discoveredEmbeds,
                  shareUrl,
                  title: candidate.filename,
                  activeFid: candidate.fsId || '',
                  files: discoveredFiles,
                  _internal: { cacheId: streamId },
                };
              }
            } catch {
              // try next probe variant
            }
          }
        }

        // Strategy B: Full-duration HLS streams via parallel batches per host
        if (candidate?.fsId && shareId && uk && Date.now() < deadlineAt) {
          const tsNow = Math.floor(Date.now() / 1000);
          const streamHosts = Array.from(
            new Set([canonicalHost, 'www.1024terabox.com', 'dm.1024terabox.com', 'www.terabox.com', host, 'dm.terabox.com'])
          );
          const fullProfiles: Array<{ endpointPath: string; clientType: number; quality: string }> = [
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_480' },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_FLV_264_480' },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_720' },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_MP4_264_480' },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_360' },
          ];
          const previewFallbackProfiles: Array<{ endpointPath: string; clientType: number; quality: string }> = [
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_480' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_FLV_264_480' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_360' },
          ];

          let shortFallback: {
            streamId: string;
            playlistText: string;
            segmentUrls: string[];
            cookieHeader: string;
            referer: string;
            totalDurationSec: number;
          } | null = null;

          const probeHlsProfile = async (
            streamHost: string,
            prof: { endpointPath: string; clientType: number; quality: string },
            streamCookie: string
          ) => {
            const streamBrowserId = getCookieValue(streamCookie, 'browserid');
            const hlsSign = computeTeraBoxStreamSign(prof.clientType, 'dubox', streamBrowserId, tsNow);
            const refererUrl = `https://${streamHost.startsWith('dm.') ? 'www.' + streamHost.slice(3) : streamHost}/`;
            const hlsEndpoint =
              `https://${streamHost}${prof.endpointPath}?uk=${encodeURIComponent(uk)}` +
              `&shareid=${encodeURIComponent(shareId)}` +
              `&type=${prof.quality}` +
              `&fid=${encodeURIComponent(candidate.fsId || '')}` +
              `&sign=${encodeURIComponent(hlsSign)}` +
              `&timestamp=${tsNow}` +
              `&jsToken=${encodeURIComponent(jsToken)}` +
              `&pcftoken=${encodeURIComponent(pcfToken)}` +
              `&dp-logid=${encodeURIComponent(dpLogId)}` +
              `&esl=1&isplayer=1&ehps=1&clienttype=${prof.clientType}&app_id=250528&web=1&channel=dubox`;

            const hlsRes = await safeFetch(hlsEndpoint, {
              method: 'GET',
              requireTeraBoxHost: true,
              timeoutMs: 4000,
              headers: {
                'User-Agent': BROWSER_UA,
                Referer: refererUrl,
                ...(streamCookie ? { Cookie: streamCookie } : {}),
              },
            });

            let m3u8Text = await hlsRes.response.text();
            let playlistBaseUrl = hlsRes.finalUrl;
            if (!m3u8Text.trim().startsWith('#EXTM3U')) return null;

            // Unwrap master variant playlist immediately so we get true segment duration & skip extra hop
            if (m3u8Text.includes('#EXT-X-STREAM-INF')) {
              const variants = extractVariantPlaylistUrls(m3u8Text, playlistBaseUrl);
              for (const variantUrl of variants.slice(0, 2)) {
                try {
                  const subRes = await safeFetch(variantUrl, {
                    method: 'GET',
                    requireTeraBoxHost: false,
                    timeoutMs: 3500,
                    headers: {
                      'User-Agent': BROWSER_UA,
                      Referer: refererUrl,
                      ...(streamCookie ? { Cookie: streamCookie } : {}),
                    },
                  });
                  const subText = await subRes.response.text();
                  if (subText.trim().startsWith('#EXTM3U') && !subText.includes('#EXT-X-STREAM-INF')) {
                    m3u8Text = subText;
                    playlistBaseUrl = subRes.finalUrl;
                    break;
                  }
                } catch {
                  // try next variant
                }
              }
            }

            const candidateId = crypto.randomUUID();
            const rewritten = rewriteHlsPlaylist(m3u8Text, playlistBaseUrl, candidateId);
            if (rewritten.segmentUrls.length === 0) return null;

            const isStillMaster = m3u8Text.includes('#EXT-X-STREAM-INF');
            const isLikelyCappedPreview =
              !isStillMaster && rewritten.segmentUrls.length <= 4 && rewritten.totalDurationSec <= 40;

            return {
              candidateId,
              rewritten,
              streamCookie,
              refererUrl,
              isLikelyCappedPreview,
            };
          };

          for (const streamHost of streamHosts) {
            if (Date.now() > deadlineAt) break;
            const streamCookie =
              streamHost === 'dm.terabox.com'
                ? hostCookies.get('www.terabox.com') || cookieHeader
                : streamHost === 'dm.1024terabox.com'
                  ? hostCookies.get('www.1024terabox.com') || cookieHeader
                  : hostCookies.get(streamHost) || cookieHeader;

            const batchResults = await Promise.allSettled(
              fullProfiles.map((prof) => probeHlsProfile(streamHost, prof, streamCookie))
            );
            for (const outcome of batchResults) {
              if (outcome.status !== 'fulfilled' || !outcome.value) continue;
              const hit = outcome.value;
              if (hit.isLikelyCappedPreview) {
                if (!shortFallback || hit.rewritten.totalDurationSec > shortFallback.totalDurationSec) {
                  shortFallback = {
                    streamId: hit.candidateId,
                    playlistText: hit.rewritten.playlistText,
                    segmentUrls: hit.rewritten.segmentUrls,
                    cookieHeader: hit.streamCookie,
                    referer: hit.refererUrl,
                    totalDurationSec: hit.rewritten.totalDurationSec,
                  };
                }
                continue;
              }
              pruneCaches();
              HLS_CACHE.set(hit.candidateId, {
                sourceUrl: rawUrl,
                fid: candidate.fsId || targetFid,
                playlistText: hit.rewritten.playlistText,
                segmentUrls: hit.rewritten.segmentUrls,
                cookieHeader: hit.streamCookie,
                referer: hit.refererUrl,
                createdAt: Date.now(),
              });
              return {
                mode: 'hls',
                hlsUrl: `/api/terabox/hls/${hit.candidateId}`,
                ...discoveredEmbeds,
                shareUrl,
                title: candidate.filename,
                activeFid: candidate.fsId || '',
                files: discoveredFiles,
                _internal: { cacheId: hit.candidateId },
              };
            }
          }

          if (!shortFallback && Date.now() < deadlineAt) {
            const fallbackHost = streamHosts[0];
            const streamCookie =
              fallbackHost === 'dm.terabox.com'
                ? hostCookies.get('www.terabox.com') || cookieHeader
                : hostCookies.get(fallbackHost) || cookieHeader;
            const fallbackResults = await Promise.allSettled(
              previewFallbackProfiles.map((prof) => probeHlsProfile(fallbackHost, prof, streamCookie))
            );
            for (const outcome of fallbackResults) {
              if (outcome.status !== 'fulfilled' || !outcome.value) continue;
              const hit = outcome.value;
              if (!shortFallback || hit.rewritten.totalDurationSec > shortFallback.totalDurationSec) {
                shortFallback = {
                  streamId: hit.candidateId,
                  playlistText: hit.rewritten.playlistText,
                  segmentUrls: hit.rewritten.segmentUrls,
                  cookieHeader: hit.streamCookie,
                  referer: hit.refererUrl,
                  totalDurationSec: hit.rewritten.totalDurationSec,
                };
              }
            }
          }

          if (shortFallback) {
            pruneCaches();
            HLS_CACHE.set(shortFallback.streamId, {
              sourceUrl: rawUrl,
              fid: candidate.fsId || targetFid,
              playlistText: shortFallback.playlistText,
              segmentUrls: shortFallback.segmentUrls,
              cookieHeader: shortFallback.cookieHeader,
              referer: shortFallback.referer,
              createdAt: Date.now(),
            });
            return {
              mode: 'hls',
              hlsUrl: `/api/terabox/hls/${shortFallback.streamId}`,
              ...discoveredEmbeds,
              shareUrl,
              title: candidate.filename,
              activeFid: candidate.fsId || '',
              files: discoveredFiles,
              _internal: { cacheId: shortFallback.streamId },
            };
          }
        }
      } catch {
        // try next shortKey / host
      }
    }
  }

  return {
    mode: 'embed',
    ...discoveredEmbeds,
    shareUrl,
    title: discoveredTitle,
    activeFid: discoveredActiveFid,
    files: discoveredFiles,
  };
}

const REFRESH_INFLIGHT = new WeakMap<object, Promise<boolean>>();

async function refreshStreamEntry(entry: CachedStreamEntry): Promise<boolean> {
  const existing = REFRESH_INFLIGHT.get(entry);
  if (existing) return existing;

  const task = (async () => {
    try {
      const refreshed = await resolveTeraBoxDirectStream(entry.sourceUrl, entry.fid, true);
      if (refreshed.mode === 'stream' && refreshed._internal?.cacheId) {
        const freshEntry = STREAM_CACHE.get(refreshed._internal.cacheId);
        if (freshEntry) {
          entry.targetUrl = freshEntry.targetUrl;
          entry.cookieHeader = freshEntry.cookieHeader;
          entry.referer = freshEntry.referer;
          entry.createdAt = Date.now();
          STREAM_CACHE.delete(refreshed._internal.cacheId);
          return true;
        }
      }
    } catch {
      // ignore refresh failure
    }
    return false;
  })().finally(() => {
    REFRESH_INFLIGHT.delete(entry);
  });

  REFRESH_INFLIGHT.set(entry, task);
  return task;
}

async function refreshHlsEntry(entry: CachedHlsEntry): Promise<boolean> {
  const existing = REFRESH_INFLIGHT.get(entry);
  if (existing) return existing;

  const task = (async () => {
    try {
      const refreshed = await resolveTeraBoxDirectStream(entry.sourceUrl, entry.fid, true);
      if (refreshed.mode === 'hls' && refreshed._internal?.cacheId) {
        const freshEntry = HLS_CACHE.get(refreshed._internal.cacheId);
        if (freshEntry) {
          entry.playlistText = freshEntry.playlistText;
          entry.segmentUrls = freshEntry.segmentUrls;
          entry.cookieHeader = freshEntry.cookieHeader;
          entry.referer = freshEntry.referer;
          entry.createdAt = Date.now();
          HLS_CACHE.delete(refreshed._internal.cacheId);
          return true;
        }
      }
    } catch {
      // ignore refresh failure
    }
    return false;
  })().finally(() => {
    REFRESH_INFLIGHT.delete(entry);
  });

  REFRESH_INFLIGHT.set(entry, task);
  return task;
}

const DEFAULT_SHARED_APP_ORIGIN =
  'https://ais-pre-q6w7mxx5type4ary65ybah-1073504740470.asia-southeast1.run.app';

function resolvePublicAppOrigin(req: Request, requestedOrigin?: unknown): string {
  if (typeof requestedOrigin === 'string' && requestedOrigin.trim().length > 0 && requestedOrigin.length <= 300) {
    try {
      const parsed = new URL(requestedOrigin.trim());
      if (
        parsed.protocol === 'https:' &&
        !parsed.username &&
        !parsed.password &&
        parsed.hostname !== 'localhost' &&
        !isPrivateOrLoopbackIp(parsed.hostname) &&
        !parsed.hostname.startsWith('ais-dev-')
      ) {
        return parsed.origin;
      }
    } catch {
      // fall through to host/default
    }
  }

  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const host = forwardedHost || req.get('host') || '';
  const hostname = host.split(':')[0].toLowerCase();
  if (
    hostname &&
    hostname !== 'localhost' &&
    !isPrivateOrLoopbackIp(hostname) &&
    !hostname.startsWith('ais-dev-')
  ) {
    return `https://${host}`;
  }
  return DEFAULT_SHARED_APP_ORIGIN;
}

function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const raw = entry.data;
    const crc = zlib.crc32(raw) >>> 0;
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirSize = centralChunks.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);

  app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
    const prodManifest = path.resolve(__dirname, 'dist', 'manifest.webmanifest');
    const devManifest = path.resolve(__dirname, 'public', 'manifest.webmanifest');
    const manifestPath = fs.existsSync(prodManifest) ? prodManifest : devManifest;
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(manifestPath);
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  const OPEN_BROWSER_NONCES = new Map<string, number>();

  const pruneOpenBrowserNonces = (): void => {
    const now = Date.now();
    for (const [key, ts] of OPEN_BROWSER_NONCES.entries()) {
      if (now - ts > 120_000) {
        OPEN_BROWSER_NONCES.delete(key);
      }
    }
    while (OPEN_BROWSER_NONCES.size > 1000) {
      const oldest = OPEN_BROWSER_NONCES.keys().next().value;
      if (!oldest) break;
      OPEN_BROWSER_NONCES.delete(oldest);
    }
  };

  const isAndroidWebViewRequest = (req: Request): boolean => {
    const xrw = String(req.headers['x-requested-with'] || '').trim();
    if (xrw && xrw.toLowerCase() !== 'xmlhttprequest') return true;
    const secChUa = String(req.headers['sec-ch-ua'] || '');
    if (/android\s*webview/i.test(secChUa)) return true;
    const ua = String(req.headers['user-agent'] || '');
    if (/android/i.test(ua) && (/;\s*wv\b/i.test(ua) || /\bVersion\/\d+\.\d+/i.test(ua))) {
      return true;
    }
    return false;
  };

  app.get('/api/client-env', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.json({ webView: isAndroidWebViewRequest(req) });
  });

  app.get('/api/open-browser', (req: Request, res: Response) => {
    const rawTarget = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    if (!rawTarget || rawTarget.length > 4096 || /[\r\n]/.test(rawTarget)) {
      res.status(400).send('Invalid target URL.');
      return;
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(rawTarget);
    } catch {
      res.status(400).send('Invalid target URL.');
      return;
    }

    if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
      res.status(400).send('Only HTTP/HTTPS URLs are supported.');
      return;
    }
    const host = parsedTarget.hostname.toLowerCase();
    if (!host || host === 'localhost' || (net.isIP(host) !== 0 && isPrivateOrLoopbackIp(host))) {
      res.status(400).send('Target host is not allowed.');
      return;
    }

    const nonce = typeof req.query.n === 'string'
      ? req.query.n.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
      : '';
    const wvParam = req.query.wv === '1';
    const isWebViewReq = isAndroidWebViewRequest(req);
    const shouldTriggerWebViewDownload =
      isWebViewReq ||
      (wvParam && Boolean(nonce) && !OPEN_BROWSER_NONCES.has(nonce));

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');

    if (shouldTriggerWebViewDownload) {
      if (nonce && req.method === 'GET') {
        pruneOpenBrowserNonces();
        OPEN_BROWSER_NONCES.set(nonce, Date.now());
      }
      res.status(200);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="open-in-browser.bin"');
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.send('Opening external browser...');
      }
      return;
    }

    res.redirect(302, parsedTarget.toString());
  });

  app.use('/api/notifications', express.json({ limit: '64kb' }));

  app.get('/api/notifications/vapid-public-key', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ publicKey: VAPID_KEYS.publicKey });
  });

  app.post('/api/notifications/subscribe', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        subscription?: {
          endpoint?: string;
          expirationTime?: number | null;
          keys?: { p256dh?: string; auth?: string };
        };
        idToken?: string;
        isStandalone?: boolean;
        deviceId?: string;
      };
      const sub = body.subscription;
      const endpoint = String(sub?.endpoint || '').trim();
      const p256dh = String(sub?.keys?.p256dh || '').trim();
      const authKey = String(sub?.keys?.auth || '').trim();
      if (!endpoint.startsWith('https://') || endpoint.length > 2000 || !p256dh || !authKey) {
        res.status(400).json({ error: 'Invalid push subscription.' });
        return;
      }

      const verifiedUser = body.idToken ? await verifyFirebaseUserToken(body.idToken) : null;
      const isAdmin = isVerifiedAdminUser(verifiedUser);
      const record: StoredPushSubscription = {
        endpoint,
        subscription: {
          endpoint,
          expirationTime: sub?.expirationTime ?? null,
          keys: { p256dh, auth: authKey },
        },
        uid: verifiedUser?.uid || null,
        deviceId: typeof body.deviceId === 'string' ? body.deviceId.slice(0, 128) : null,
        isAdmin,
        isStandalone: Boolean(body.isStandalone),
        updatedAt: Date.now(),
      };
      PUSH_SUBSCRIPTIONS.set(endpoint, record);
      saveStoredPushSubscriptions();
      res.json({ ok: true, isAdmin });
    } catch {
      res.status(400).json({ error: 'Could not register push subscription.' });
    }
  });

  app.post('/api/notifications/device-role', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        endpoint?: string;
        idToken?: string;
        isStandalone?: boolean;
        deviceId?: string;
      };
      const endpoint = String(body.endpoint || '').trim();
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.slice(0, 128) : '';
      const verifiedUser = body.idToken ? await verifyFirebaseUserToken(body.idToken) : null;
      const isAdmin = isVerifiedAdminUser(verifiedUser);

      let updated = 0;
      if (endpoint && PUSH_SUBSCRIPTIONS.has(endpoint)) {
        const existing = PUSH_SUBSCRIPTIONS.get(endpoint)!;
        existing.uid = verifiedUser?.uid || null;
        existing.isAdmin = isAdmin;
        if (typeof body.isStandalone === 'boolean') existing.isStandalone = body.isStandalone;
        existing.updatedAt = Date.now();
        updated += 1;
      } else if (deviceId) {
        for (const item of PUSH_SUBSCRIPTIONS.values()) {
          if (item.deviceId === deviceId) {
            item.uid = verifiedUser?.uid || null;
            item.isAdmin = isAdmin;
            if (typeof body.isStandalone === 'boolean') item.isStandalone = body.isStandalone;
            item.updatedAt = Date.now();
            updated += 1;
          }
        }
      }
      if (updated > 0) saveStoredPushSubscriptions();
      res.json({ ok: true, isAdmin, updated });
    } catch {
      res.status(400).json({ error: 'Invalid device role payload.' });
    }
  });

  app.post('/api/notifications/unsubscribe', (req: Request, res: Response) => {
    const endpoint = String((req.body as { endpoint?: string } | undefined)?.endpoint || '').trim();
    if (endpoint && PUSH_SUBSCRIPTIONS.delete(endpoint)) {
      saveStoredPushSubscriptions();
    }
    res.json({ ok: true });
  });

  app.post('/api/notifications/broadcast', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }

    const body = (req.body || {}) as {
      notifId?: string;
      type?: 'drama' | 'episode';
      dramaId?: string;
      dramaTitle?: string;
      episodeId?: string;
      episodeCount?: number;
      startEp?: number;
      endEp?: number;
      seasonNumber?: number | null;
      posterUrl?: string;
    };

    const dramaId = String(body.dramaId || '').trim();
    if (!dramaId) {
      res.status(400).json({ error: 'dramaId is required.' });
      return;
    }

    const notifId = String(body.notifId || `notif_${Date.now()}`).slice(0, 128);
    const kind = body.type === 'episode' ? 'episode' : 'drama';
    const rawTitle = String(body.dramaTitle || '').trim();
    const displayDramaTitle = rawTitle || 'DramaNitam Series';
    const epCount = Math.max(0, Number(body.episodeCount) || 0);
    const startEp = Math.max(1, Number(body.startEp) || 1);
    const endEp = Math.max(startEp, Number(body.endEp) || startEp);
    const seasonNum = Number.isInteger(body.seasonNumber) && Number(body.seasonNumber) > 1 ? Number(body.seasonNumber) : null;
    const seasonPrefix = seasonNum ? `Season ${String(seasonNum).padStart(2, '0')} · ` : '';

    let notifTitle = 'New Drama on DramaNitam';
    let notifBody = `${displayDramaTitle} is now available to watch.`;
    if (kind === 'drama') {
      if (epCount > 0) {
        notifTitle = rawTitle ? `New Drama: ${rawTitle}` : 'New Drama Posted';
        notifBody = `${epCount} ${epCount === 1 ? 'episode' : 'episodes'} ready to stream now.`;
      } else {
        notifTitle = rawTitle ? `New Drama: ${rawTitle}` : 'New Drama Posted';
        notifBody = 'Tap to view details and watch on DramaNitam.';
      }
    } else {
      notifTitle = rawTitle ? `${rawTitle} · New ${epCount > 1 ? 'Episodes' : 'Episode'}` : `New ${epCount > 1 ? 'Episodes' : 'Episode'} Posted`;
      notifBody = epCount > 1
        ? `${seasonPrefix}Episodes ${startEp}–${endEp} are now streaming.`
        : `${seasonPrefix}Episode ${startEp} is now streaming.`;
    }

    const targetUrl = body.episodeId
      ? `/?drama=${encodeURIComponent(dramaId)}&ep=${encodeURIComponent(String(body.episodeId))}`
      : `/?drama=${encodeURIComponent(dramaId)}`;

    const pushPayload = JSON.stringify({
      id: notifId,
      title: notifTitle,
      body: notifBody,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      image: typeof body.posterUrl === 'string' && body.posterUrl.startsWith('https://') ? body.posterUrl : undefined,
      tag: notifId,
      url: targetUrl,
      dramaId,
      episodeId: body.episodeId || null,
    });

    let sent = 0;
    let skippedAdmin = 0;
    let removed = 0;
    const toDelete: string[] = [];

    const targets: StoredPushSubscription[] = [];
    for (const sub of PUSH_SUBSCRIPTIONS.values()) {
      if (sub.isAdmin || (sub.uid && sub.uid === adminUser?.uid)) {
        skippedAdmin += 1;
        continue;
      }
      targets.push(sub);
    }

    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await webpush.sendNotification(target.subscription, pushPayload, { TTL: 86400 });
          sent += 1;
        } catch (err: unknown) {
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            toDelete.push(target.endpoint);
          }
        }
      })
    );

    if (toDelete.length > 0) {
      toDelete.forEach((ep) => {
        if (PUSH_SUBSCRIPTIONS.delete(ep)) removed += 1;
      });
      saveStoredPushSubscriptions();
    }

    res.json({ ok: true, sent, skippedAdmin, removed });
  });

  app.get(['/DramaNitam.apk', '/api/android/DramaNitam.apk'], (_req: Request, res: Response) => {
    const prodApk = path.resolve(__dirname, 'dist', 'DramaNitam.apk');
    const devApk = path.resolve(__dirname, 'public', 'DramaNitam.apk');
    const apkPath = fs.existsSync(prodApk) ? prodApk : devApk;
    if (!fs.existsSync(apkPath)) {
      res.status(404).send('APK package not found.');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="DramaNitam.apk"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(apkPath);
  });

  app.get('/api/android/apk-kit.zip', (req: Request, res: Response) => {
    const appOrigin = resolvePublicAppOrigin(req, req.query.origin);
    const parsedOrigin = new URL(appOrigin);

    const packageJson = JSON.stringify(
      {
        name: 'dramanitam-android',
        version: '1.0.0',
        private: true,
        description: 'Android APK wrapper for DramaNitam',
        scripts: {
          'cap:sync': 'npx cap sync android',
          'apk:debug': 'cd android && ./gradlew assembleDebug',
        },
        dependencies: {
          '@capacitor/android': '^6.2.0',
          '@capacitor/core': '^6.2.0',
        },
        devDependencies: {
          '@capacitor/cli': '^6.2.0',
        },
      },
      null,
      2
    );

    const capacitorConfig = JSON.stringify(
      {
        appId: 'com.dramanitam.app',
        appName: 'DramaNitam',
        webDir: 'www',
        backgroundColor: '#09090d',
        server: {
          url: appOrigin,
          cleartext: false,
          androidScheme: 'https',
          allowNavigation: [
            parsedOrigin.host,
            '*.firebaseapp.com',
            '*.googleapis.com',
            'accounts.google.com',
          ],
        },
        android: {
          backgroundColor: '#09090d',
          allowMixedContent: true,
        },
      },
      null,
      2
    );

    const twaManifest = JSON.stringify(
      {
        packageId: 'com.dramanitam.app',
        host: parsedOrigin.host,
        name: 'DramaNitam',
        launcherName: 'DramaNitam',
        display: 'standalone',
        themeColor: '#09090D',
        themeColorDark: '#09090D',
        navigationColor: '#09090D',
        navigationColorDark: '#09090D',
        navigationDividerColor: '#09090D',
        navigationDividerColorDark: '#09090D',
        backgroundColor: '#09090D',
        enableNotifications: false,
        startUrl: '/',
        iconUrl: `${appOrigin}/pwa-512x512.png`,
        maskableIconUrl: `${appOrigin}/pwa-maskable-512x512.png`,
        splashScreenFadeOutDuration: 300,
        appVersionName: '1.0.0',
        appVersionCode: 1,
        orientation: 'portrait',
        webManifestUrl: `${appOrigin}/manifest.webmanifest`,
      },
      null,
      2
    );

    const fallbackHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DramaNitam</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#09090d; color:#f4f4f8; font-family:system-ui,-apple-system,sans-serif; padding:24px; text-align:center; }
    .card { max-width:340px; padding:24px; border-radius:16px; background:#14141d; border:1px solid rgba(255,255,255,0.1); }
    a { display:inline-block; margin-top:16px; padding:12px 20px; border-radius:10px; background:linear-gradient(135deg,#ec4899,#a855f7); color:#fff; text-decoration:none; font-weight:700; }
  </style>
</head>
<body>
  <div class="card">
    <h1 style="margin:0 0 8px;font-size:1.25rem;">DramaNitam</h1>
    <p style="margin:0;color:#9ea0b8;font-size:0.9rem;">Connect to the internet and tap below to load DramaNitam.</p>
    <a href="${appOrigin}">Open DramaNitam</a>
  </div>
</body>
</html>
`;

    const githubWorkflow = `name: Build DramaNitam Android APK

on:
  workflow_dispatch:
  push:
    branches: [ main, master ]

jobs:
  build-apk:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Set up Java 17
        uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '17'

      - name: Install dependencies & generate Android project
        run: |
          npm install
          npx cap add android
          npx cap sync android

      - name: Apply DramaNitam launcher icon if present
        run: |
          if [ -f "assets/icon-512.png" ]; then
            for dir in android/app/src/main/res/mipmap-*; do
              cp assets/icon-512.png "$dir/ic_launcher.png" || true
              cp assets/icon-512.png "$dir/ic_launcher_round.png" || true
              cp assets/icon-512.png "$dir/ic_launcher_foreground.png" || true
            done
          fi

      - name: Build Debug APK
        run: |
          cd android
          chmod +x gradlew
          ./gradlew assembleDebug

      - name: Copy APK to output filename
        run: cp android/app/build/outputs/apk/debug/app-debug.apk DramaNitam-debug.apk

      - name: Upload DramaNitam APK artifact
        uses: actions/upload-artifact@v4
        with:
          name: DramaNitam-APK
          path: DramaNitam-debug.apk
`;

    const readmeMd = `# DramaNitam Android APK Builder Kit

Configured App URL: ${appOrigin}

## Fastest Way on Android (No APK Build Needed)
1. Open **Google Chrome** on your Android phone and visit: ${appOrigin}
2. Tap the three dots menu (**⋮** top right) -> **Install app**.
   Android Chrome installs DramaNitam directly onto your home screen and app drawer.

## Option 1: Free Cloud APK Build via GitHub Actions (No Android Studio Needed)
1. Create a new GitHub repository and upload all files from this ZIP (including \`.github/workflows/build-apk.yml\`).
2. Open the **Actions** tab on GitHub -> click **Build DramaNitam Android APK** -> **Run workflow**.
3. Wait ~2 minutes, open the finished run, and download **DramaNitam-APK** (\`DramaNitam-debug.apk\`) directly on your phone.

> Note: Online web packagers like PWABuilder cannot package \`*.run.app\` URLs directly because Cloud Run blocks automated packager servers with HTTP 403. Using GitHub Actions or Chrome's built-in **Install app** avoids that block completely.

## Option 2: Local Build (Node.js + Java 17 + Android SDK)
\`\`\`bash
npm install
npx cap add android
npx cap sync android
cd android && ./gradlew assembleDebug
# APK output: android/app/build/outputs/apk/debug/app-debug.apk
\`\`\`
`;

    const entries: Array<{ name: string; data: Buffer }> = [
      { name: 'package.json', data: Buffer.from(packageJson, 'utf8') },
      { name: 'capacitor.config.json', data: Buffer.from(capacitorConfig, 'utf8') },
      { name: 'twa-manifest.json', data: Buffer.from(twaManifest, 'utf8') },
      { name: 'www/index.html', data: Buffer.from(fallbackHtml, 'utf8') },
      { name: '.github/workflows/build-apk.yml', data: Buffer.from(githubWorkflow, 'utf8') },
      { name: 'README.md', data: Buffer.from(readmeMd, 'utf8') },
    ];

    const iconPath = path.resolve(__dirname, 'public', 'pwa-512x512.png');
    if (fs.existsSync(iconPath)) {
      entries.push({ name: 'assets/icon-512.png', data: fs.readFileSync(iconPath) });
    }

    const zipBuffer = createZipBuffer(entries);
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="DramaNitam-Android-APK-Kit.zip"');
    res.setHeader('Content-Length', String(zipBuffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(zipBuffer);
  });

  app.get('/api/terabox/resolve', async (req: Request, res: Response) => {
    const rawUrl = req.query.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
      res.status(400).json({ ok: false, error: 'Missing or invalid query parameter: url' });
      return;
    }

    const rawFid = typeof req.query.fid === 'string' ? req.query.fid.replace(/[^0-9]/g, '') : '';
    const bypassCache = req.query.fresh === '1';

    try {
      const resolved = await resolveTeraBoxDirectStream(rawUrl.trim(), rawFid, bypassCache);
      const { _internal: _discard, ...publicPayload } = resolved as ResolvedTeraBoxPayload & { _internal?: unknown };
      void _discard;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, ...publicPayload });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid TeraBox link.';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.get('/api/terabox/hls/:streamId', (req: Request, res: Response) => {
    const streamId = req.params.streamId;
    if (typeof streamId !== 'string' || !/^[a-f0-9-]{36}$/i.test(streamId)) {
      res.status(400).send('Invalid stream identifier.');
      return;
    }
    pruneCaches();
    const entry = HLS_CACHE.get(streamId);
    if (!entry) {
      res.status(404).send('Stream playlist expired or not found.');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(entry.playlistText);
  });

  async function prefetchSegmentIntoCache(
    streamId: string,
    entry: CachedHlsEntry,
    segIdx: number
  ): Promise<CachedSegmentEntry | null> {
    const segUrl = entry.segmentUrls[segIdx];
    if (!segUrl) return null;
    const cacheKey = `${streamId}:${segIdx}`;
    const existing = SEG_PREFETCH_CACHE.get(cacheKey);
    if (existing && Date.now() - existing.createdAt <= SEG_PREFETCH_TTL_MS) {
      return existing;
    }
    const inflight = SEG_PREFETCH_INFLIGHT.get(cacheKey);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const upstream = await safeFetch(segUrl, {
          method: 'GET',
          requireTeraBoxHost: false,
          timeoutMs: 15000,
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: entry.referer,
            ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
          },
        });
        const upstreamRes = upstream.response;
        if (!upstreamRes.ok) {
          await upstreamRes.body?.cancel().catch(() => {});
          return null;
        }
        const ct = (upstreamRes.headers.get('content-type') || 'video/mp2t').toLowerCase();
        const len = Number(upstreamRes.headers.get('content-length') || 0);
        if (ct.includes('mpegurl') || segUrl.toLowerCase().includes('.m3u8') || len > MAX_SEG_PREFETCH_TOTAL_BYTES / 4) {
          await upstreamRes.body?.cancel().catch(() => {});
          return null;
        }
        const ab = await upstreamRes.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length > 0 && buf.length <= MAX_SINGLE_SEG_CACHE_BYTES) {
          const item: CachedSegmentEntry = {
            buffer: buf,
            contentType: upstreamRes.headers.get('content-type') || 'video/mp2t',
            createdAt: Date.now(),
          };
          SEG_PREFETCH_CACHE.set(cacheKey, item);
          pruneCaches();
          return item;
        }
        return null;
      } catch {
        return null;
      } finally {
        SEG_PREFETCH_INFLIGHT.delete(cacheKey);
      }
    })();

    SEG_PREFETCH_INFLIGHT.set(cacheKey, task);
    return task;
  }

  function scheduleSegmentPrefetch(streamId: string, entry: CachedHlsEntry, currentIdx: number): void {
    for (const offset of [1, 2]) {
      const nextIdx = currentIdx + offset;
      if (nextIdx >= 0 && nextIdx < entry.segmentUrls.length) {
        const nextUrl = entry.segmentUrls[nextIdx];
        if (nextUrl && !nextUrl.toLowerCase().includes('.m3u8')) {
          void prefetchSegmentIntoCache(streamId, entry, nextIdx);
        }
      }
    }
  }

  app.get('/api/terabox/hls-seg/:streamId/:segIdx', async (req: Request, res: Response) => {
    const streamId = req.params.streamId;
    const segIdx = Number(req.params.segIdx);
    if (
      typeof streamId !== 'string' ||
      !/^[a-f0-9-]{36}$/i.test(streamId) ||
      !Number.isInteger(segIdx) ||
      segIdx < 0
    ) {
      res.status(400).send('Invalid segment identifier.');
      return;
    }

    pruneCaches();
    const entry = HLS_CACHE.get(streamId);
    let targetUrl = entry?.segmentUrls[segIdx];
    if (!entry || !targetUrl) {
      res.status(404).send('Segment expired or not found.');
      return;
    }

    const segCacheKey = `${streamId}:${segIdx}`;
    const cachedSeg = SEG_PREFETCH_CACHE.get(segCacheKey);
    if (cachedSeg && Date.now() - cachedSeg.createdAt <= SEG_PREFETCH_TTL_MS) {
      res.status(200);
      res.setHeader('Content-Type', cachedSeg.contentType);
      res.setHeader('Content-Length', String(cachedSeg.buffer.length));
      res.setHeader('Cache-Control', 'no-store');
      res.send(cachedSeg.buffer);
      scheduleSegmentPrefetch(streamId, entry, segIdx);
      return;
    }

    try {
      let upstream = await safeFetch(targetUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        timeoutMs: 20000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: entry.referer,
          ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
        },
      });
      if (
        (upstream.response.status === 401 || upstream.response.status === 403 || upstream.response.status === 404 || upstream.response.status === 410) &&
        entry.sourceUrl
      ) {
        await upstream.response.body?.cancel().catch(() => {});
        if (await refreshHlsEntry(entry) && entry.segmentUrls[segIdx]) {
          targetUrl = entry.segmentUrls[segIdx];
          upstream = await safeFetch(targetUrl, {
            method: 'GET',
            requireTeraBoxHost: false,
            timeoutMs: 20000,
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: entry.referer,
              ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
            },
          });
        }
      }

      const upstreamRes = upstream.response;
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        res.status(upstreamRes.status).send('Upstream segment unavailable.');
        return;
      }

      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
      const contentLen = Number(upstreamRes.headers.get('content-length') || 0);
      const isNestedPlaylist =
        (contentType.includes('mpegurl') || targetUrl.toLowerCase().includes('.m3u8')) &&
        contentLen < 2 * 1024 * 1024;

      if (isNestedPlaylist) {
        const subM3u8Text = await upstreamRes.text();
        if (subM3u8Text.trim().startsWith('#EXTM3U')) {
          const childId = crypto.randomUUID();
          const rewrittenChild = rewriteHlsPlaylist(subM3u8Text, upstream.finalUrl, childId);
          HLS_CACHE.set(childId, {
            sourceUrl: entry.sourceUrl,
            fid: entry.fid,
            playlistText: rewrittenChild.playlistText,
            segmentUrls: rewrittenChild.segmentUrls,
            cookieHeader: entry.cookieHeader,
            referer: entry.referer,
            createdAt: Date.now(),
          });
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.send(rewrittenChild.playlistText);
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', contentType || 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(subM3u8Text);
        return;
      }

      const resolvedContentType = upstreamRes.headers.get('content-type') || 'video/mp2t';
      res.status(upstreamRes.status);
      res.setHeader('Content-Type', resolvedContentType);
      res.setHeader('Cache-Control', 'no-store');
      const len = upstreamRes.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      if (!upstreamRes.body) {
        res.end();
        return;
      }

      // Start prefetching upcoming segments immediately so playback doesn't stall mid-video
      scheduleSegmentPrefetch(streamId, entry, segIdx);

      const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream);
      req.on('close', () => {
        nodeStream.destroy();
      });
      await pipeline(nodeStream, res);
    } catch {
      if (!res.headersSent) res.status(502).send('Failed to fetch stream segment.');
      else res.end();
    }
  });

  app.get('/api/terabox/stream/:streamId', async (req: Request, res: Response) => {
    const streamId = req.params.streamId;
    if (typeof streamId !== 'string' || !/^[a-f0-9-]{36}$/i.test(streamId)) {
      res.status(400).send('Invalid stream identifier.');
      return;
    }

    pruneCaches();
    const entry = STREAM_CACHE.get(streamId);
    if (!entry) {
      res.status(404).send('Stream session expired or not found.');
      return;
    }

    const rawRange = req.headers.range;
    let rangeHeader: string | undefined;
    if (typeof rawRange === 'string') {
      const m = rawRange.trim().match(/^bytes=(\d+)-(\d*)$/i);
      if (m) {
        const startByte = Number(m[1]);
        const endRaw = m[2];
        if (endRaw) {
          const requestedEnd = Number(endRaw);
          const cappedEnd = Math.min(requestedEnd, startByte + STREAM_RANGE_CHUNK_BYTES - 1);
          rangeHeader = `bytes=${startByte}-${Math.max(startByte, cappedEnd)}`;
        } else {
          const defaultEnd =
            entry.size > startByte
              ? Math.min(entry.size - 1, startByte + STREAM_RANGE_CHUNK_BYTES - 1)
              : startByte + STREAM_RANGE_CHUNK_BYTES - 1;
          rangeHeader = `bytes=${startByte}-${defaultEnd}`;
        }
      }
    }

    try {
      let upstream = await safeFetch(entry.targetUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        timeoutMs: 20000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: entry.referer,
          ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
      });

      if (
        (upstream.response.status === 401 || upstream.response.status === 403 || upstream.response.status === 404 || upstream.response.status === 410) &&
        entry.sourceUrl
      ) {
        await upstream.response.body?.cancel().catch(() => {});
        if (await refreshStreamEntry(entry)) {
          upstream = await safeFetch(entry.targetUrl, {
            method: 'GET',
            requireTeraBoxHost: false,
            timeoutMs: 20000,
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: entry.referer,
              ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
              ...(rangeHeader ? { Range: rangeHeader } : {}),
            },
          });
        }
      }

      const upstreamRes = upstream.response;
      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        await upstreamRes.body?.cancel().catch(() => {});
        res.status(upstreamRes.status).send('Upstream video source unavailable.');
        return;
      }

      const contentType = upstreamRes.headers.get('content-type');
      const resolvedType =
        contentType && !contentType.includes('application/octet-stream')
          ? contentType
          : entry.mimeType;

      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange && entry.size <= 0) {
        const totalMatch = contentRange.match(/\/(\d+)$/);
        if (totalMatch?.[1]) {
          const parsedTotal = Number(totalMatch[1]);
          if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
            entry.size = parsedTotal;
          }
        }
      }

      res.status(upstreamRes.status);
      res.setHeader('Content-Type', resolvedType);
      res.setHeader('Accept-Ranges', upstreamRes.headers.get('accept-ranges') || 'bytes');
      res.setHeader('Cache-Control', 'no-store');

      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream);
      req.on('close', () => {
        nodeStream.destroy();
      });
      await pipeline(nodeStream, res);
    } catch {
      if (!res.headersSent) {
        res.status(502).send('Failed to stream video.');
      } else {
        res.end();
      }
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('sw.js') ||
          filePath.endsWith('index.html') ||
          filePath.endsWith('ad-frame.html')
        ) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
      },
    }));
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DramaNitam server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
