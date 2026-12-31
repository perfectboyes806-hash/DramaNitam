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
const PUSH_STORE_DIR = process.env.DRAMANITAM_DATA_DIR
  ? path.resolve(process.env.DRAMANITAM_DATA_DIR)
  : path.resolve(__dirname, '.data');
const BACKUP_STORE_DIR = path.join(PUSH_STORE_DIR, '.backups');
const PUSH_VAPID_FILE = path.join(PUSH_STORE_DIR, 'vapid.json');
const PUSH_SUBS_FILE = path.join(PUSH_STORE_DIR, 'push-subscriptions.json');
const RECENT_NOTIFS_FILE = path.join(PUSH_STORE_DIR, 'recent-notifications.json');
const REGISTERED_USERS_FILE = path.join(PUSH_STORE_DIR, 'registered-users.json');
const ANALYTICS_DAILY_FILE = path.join(PUSH_STORE_DIR, 'analytics-daily.json');
const DRAMA_COMMENTS_FILE = path.join(PUSH_STORE_DIR, 'drama-comments.json');
const DRAMA_VIEWS_FILE = path.join(PUSH_STORE_DIR, 'drama-views.json');
const LINK_REPORTS_FILE = path.join(PUSH_STORE_DIR, 'link-reports.json');
const USER_AVATARS_FILE = path.join(PUSH_STORE_DIR, 'user-avatars.json');
const SHARE_LINKS_FILE = path.join(PUSH_STORE_DIR, 'share-links.json');
const PENDING_INSTALL_SHARES_FILE = path.join(PUSH_STORE_DIR, 'pending-install-shares.json');
const CATALOG_CACHE_FILE = path.join(PUSH_STORE_DIR, 'catalog-cache.json');

interface StoredReleaseNotification {
  id: string;
  type: 'drama' | 'episode' | 'custom';
  title: string;
  body: string;
  dramaId: string;
  episodeId: string | null;
  posterUrl: string | null;
  url: string;
  createdAt: number;
}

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
  displayName?: string;
  provider?: string;
  expiresAt: number;
}

const VERIFIED_TOKEN_CACHE = new Map<string, VerifiedFirebaseUser>();
const PUSH_SUBSCRIPTIONS = new Map<string, StoredPushSubscription>();
let RECENT_NOTIFICATIONS: StoredReleaseNotification[] = [];

const ACTIVE_PRESENCE_TTL_MS = 45_000;
interface ActivePresenceRecord {
  deviceId: string;
  uid: string | null;
  email: string | null;
  name: string | null;
  signedIn: boolean;
  isAdmin: boolean;
  route: string;
  dramaTitle: string | null;
  platform: string;
  firstSeenAt: number;
  lastSeenAt: number;
}
const ACTIVE_PRESENCE = new Map<string, ActivePresenceRecord>();

function pruneExpiredActivePresence(now = Date.now()): void {
  for (const [key, rec] of ACTIVE_PRESENCE.entries()) {
    if (now - rec.lastSeenAt > ACTIVE_PRESENCE_TTL_MS) {
      ACTIVE_PRESENCE.delete(key);
    }
  }
  if (ACTIVE_PRESENCE.size > 5000) {
    const oldest = Array.from(ACTIVE_PRESENCE.entries()).sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
    const excess = ACTIVE_PRESENCE.size - 5000;
    for (let i = 0; i < excess; i++) {
      ACTIVE_PRESENCE.delete(oldest[i][0]);
    }
  }
}

function parsePresenceJsonBody(req: Request): Record<string, unknown> {
  const raw = req.body;
  if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function ensurePushStoreDir(): void {
  try {
    fs.mkdirSync(PUSH_STORE_DIR, { recursive: true });
    fs.mkdirSync(BACKUP_STORE_DIR, { recursive: true });
  } catch {
    // Ignore on read-only filesystems
  }
}

function getBackupFilePath(targetFile: string): string {
  return path.join(BACKUP_STORE_DIR, `${path.basename(targetFile)}.bak`);
}

function readJsonFileWithBackup(targetFile: string): unknown {
  const backupFile = getBackupFilePath(targetFile);
  for (const candidate of [targetFile, backupFile]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf8');
      if (!raw || !raw.trim()) continue;
      const parsed = JSON.parse(raw);
      if (candidate === backupFile && parsed !== null && typeof parsed === 'object') {
        try {
          const tmpFile = `${targetFile}.tmp`;
          fs.writeFileSync(tmpFile, raw, 'utf8');
          fs.renameSync(tmpFile, targetFile);
        } catch {
          // Best-effort restore
        }
      }
      return parsed;
    } catch {
      // Fall back to backup file
    }
  }
  return null;
}

function writeJsonFileWithBackup(targetFile: string, data: unknown, pretty = false): void {
  ensurePushStoreDir();
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  const tmpFile = `${targetFile}.tmp`;
  fs.writeFileSync(tmpFile, payload, 'utf8');
  fs.renameSync(tmpFile, targetFile);
  try {
    const backupFile = getBackupFilePath(targetFile);
    const bakTmpFile = `${backupFile}.tmp`;
    fs.writeFileSync(bakTmpFile, payload, 'utf8');
    fs.renameSync(bakTmpFile, backupFile);
  } catch {
    // Backup mirror is best-effort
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
    const parsed = readJsonFileWithBackup(PUSH_VAPID_FILE) as {
      publicKey?: string;
      privateKey?: string;
    } | null;
    if (parsed?.publicKey && parsed?.privateKey) {
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject };
    }
  } catch {
    // Fall through to generate
  }
  const generated = webpush.generateVAPIDKeys();
  ensurePushStoreDir();
  try {
    writeJsonFileWithBackup(PUSH_VAPID_FILE, generated, false);
  } catch {
    // Ignore on read-only filesystems
  }
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}

function isValidPublicPushEndpoint(rawEndpoint: string): boolean {
  if (!rawEndpoint || rawEndpoint.length > 2000) return false;
  try {
    const parsed = new URL(rawEndpoint);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeNotificationPosterUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('https://')) return null;
  if (trimmed.includes('dramanitam.app/icon.svg')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function loadStoredPushSubscriptions(): void {
  try {
    const parsed = readJsonFileWithBackup(PUSH_SUBS_FILE);
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (
        item &&
        typeof item.endpoint === 'string' &&
        isValidPublicPushEndpoint(item.endpoint) &&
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
    writeJsonFileWithBackup(PUSH_SUBS_FILE, entries, false);
  } catch {
    // Ignore write failures
  }
}

function loadRecentNotifications(): void {
  try {
    const parsed = readJsonFileWithBackup(RECENT_NOTIFS_FILE);
    if (!Array.isArray(parsed)) return;
    RECENT_NOTIFICATIONS = parsed
      .filter((n) => n && typeof n.id === 'string' && typeof n.title === 'string')
      .slice(-30) as StoredReleaseNotification[];
  } catch {
    // Ignore malformed store
  }
}

function saveRecentNotifications(): void {
  ensurePushStoreDir();
  try {
    RECENT_NOTIFICATIONS = RECENT_NOTIFICATIONS
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-30);
    writeJsonFileWithBackup(RECENT_NOTIFS_FILE, RECENT_NOTIFICATIONS, false);
  } catch {
    // Ignore write failures
  }
}

interface StoredRegisteredUser {
  uid: string;
  name: string;
  email: string;
  coins: number;
  membership: string;
  provider: string;
  createdAtMs: number;
  lastSeenAtMs: number;
}

const REGISTERED_USERS = new Map<string, StoredRegisteredUser>();
const REMOVED_USER_AT_MS = new Map<string, number>();

function loadRegisteredUsers(): void {
  try {
    const parsed = readJsonFileWithBackup(REGISTERED_USERS_FILE);
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (item && typeof item.uid === 'string' && item.uid.trim() && typeof item.email === 'string' && item.email.trim()) {
        REGISTERED_USERS.set(String(item.uid), {
          uid: String(item.uid),
          name: String(item.name || item.email.split('@')[0] || 'Viewer').slice(0, 80),
          email: String(item.email).trim().toLowerCase().slice(0, 254),
          coins: Number.isFinite(Number(item.coins)) ? Number(item.coins) : 50,
          membership: typeof item.membership === 'string' ? item.membership : 'free',
          provider: typeof item.provider === 'string' ? item.provider : 'google',
          createdAtMs: Number(item.createdAtMs) || Date.now(),
          lastSeenAtMs: Number(item.lastSeenAtMs) || Date.now(),
        });
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function saveRegisteredUsers(): void {
  try {
    const entries = Array.from(REGISTERED_USERS.values())
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, 2000);
    writeJsonFileWithBackup(REGISTERED_USERS_FILE, entries, true);
  } catch (err) {
    console.error('[users] Failed to persist registered users:', err);
  }
}

function upsertRegisteredUser(
  input: { uid: string; email: string; name?: string; provider?: string },
  forceOverrideRemoval = false
): StoredRegisteredUser | null {
  const uid = String(input.uid || '').trim();
  const email = String(input.email || '').trim().toLowerCase().slice(0, 254);
  if (!uid || !email) return null;

  const removedAt = REMOVED_USER_AT_MS.get(uid) || 0;
  if (!forceOverrideRemoval && removedAt > 0 && Date.now() - removedAt < 24 * 60 * 60 * 1000 && !REGISTERED_USERS.has(uid)) {
    return null;
  }
  if (forceOverrideRemoval) {
    REMOVED_USER_AT_MS.delete(uid);
  }

  const existing = REGISTERED_USERS.get(uid);
  const now = Date.now();
  const cleanName = String(input.name || '').trim().slice(0, 80);
  const fallbackName = email.split('@')[0] || 'Viewer';
  const nextName = cleanName || (existing && existing.name) || fallbackName;
  const record: StoredRegisteredUser = {
    uid,
    name: nextName,
    email,
    coins: existing ? existing.coins : 50,
    membership: existing ? existing.membership : 'free',
    provider: String(input.provider || existing?.provider || 'google').slice(0, 32),
    createdAtMs: existing ? existing.createdAtMs : now,
    lastSeenAtMs: now,
  };
  const changed =
    !existing ||
    existing.name !== record.name ||
    existing.email !== record.email ||
    (now - existing.lastSeenAtMs > 60_000);
  REGISTERED_USERS.set(uid, record);
  if (changed) {
    saveRegisteredUsers();
  }
  return record;
}

interface DailyAnalyticsRecord {
  date: string;
  visits: number;
  errors: number;
  uniqueVisitors: string[];
  hourlyVisits: number[];
  countries: Record<string, number>;
  sources: Record<string, number>;
  updatedAtMs: number;
}

const DAILY_ANALYTICS = new Map<string, DailyAnalyticsRecord>();
const VISIT_DEDUPE_CACHE = new Map<string, number>();

function sanitizeDateKey(rawDate?: unknown): string {
  const todayIso = new Date().toISOString().slice(0, 10);
  if (typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
    const parsed = Date.parse(rawDate.trim() + 'T00:00:00Z');
    const nowMs = Date.now();
    if (Number.isFinite(parsed) && Math.abs(nowMs - parsed) <= 3 * 86_400_000) {
      return rawDate.trim();
    }
  }
  return todayIso;
}

function getOrCreateDailyAnalytics(dateKey: string): DailyAnalyticsRecord {
  let rec = DAILY_ANALYTICS.get(dateKey);
  if (!rec) {
    rec = {
      date: dateKey,
      visits: 0,
      errors: 0,
      uniqueVisitors: [],
      hourlyVisits: Array(24).fill(0),
      countries: {},
      sources: {},
      updatedAtMs: Date.now(),
    };
    DAILY_ANALYTICS.set(dateKey, rec);
  }
  if (!Array.isArray(rec.hourlyVisits) || rec.hourlyVisits.length !== 24) {
    rec.hourlyVisits = Array(24).fill(0);
  }
  if (!Array.isArray(rec.uniqueVisitors)) {
    rec.uniqueVisitors = [];
  }
  if (!rec.countries || typeof rec.countries !== 'object') {
    rec.countries = {};
  }
  if (!rec.sources || typeof rec.sources !== 'object') {
    rec.sources = {};
  }
  return rec;
}

function loadDailyAnalytics(): void {
  try {
    if (!fs.existsSync(ANALYTICS_DAILY_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(ANALYTICS_DAILY_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (item && typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
        DAILY_ANALYTICS.set(item.date, {
          date: item.date,
          visits: Number(item.visits) || 0,
          errors: Number(item.errors) || 0,
          uniqueVisitors: Array.isArray(item.uniqueVisitors) ? item.uniqueVisitors.slice(-2000).map(String) : [],
          hourlyVisits: Array.isArray(item.hourlyVisits) && item.hourlyVisits.length === 24
            ? item.hourlyVisits.map((n: unknown) => Number(n) || 0)
            : Array(24).fill(0),
          countries: item.countries && typeof item.countries === 'object' ? (item.countries as Record<string, number>) : {},
          sources: item.sources && typeof item.sources === 'object' ? (item.sources as Record<string, number>) : {},
          updatedAtMs: Number(item.updatedAtMs) || Date.now(),
        });
      }
    }
  } catch {
    // Ignore malformed analytics file
  }
}

let analyticsSaveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSaveDailyAnalytics(): void {
  if (analyticsSaveTimer) return;
  analyticsSaveTimer = setTimeout(() => {
    analyticsSaveTimer = null;
    ensurePushStoreDir();
    try {
      const entries = Array.from(DAILY_ANALYTICS.values())
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 60);
      fs.writeFileSync(ANALYTICS_DAILY_FILE, JSON.stringify(entries, null, 2), 'utf8');
    } catch {
      // Ignore write failures
    }
  }, 800);
}

const REGION_DISPLAY = typeof Intl !== 'undefined' && Intl.DisplayNames
  ? new Intl.DisplayNames(['en'], { type: 'region' })
  : null;

function resolveCountryFromRequest(req: Request, tzHint?: unknown): string {
  const headerCode = String(
    req.headers['cf-ipcountry'] ||
    req.headers['x-appengine-country'] ||
    req.headers['x-vercel-ip-country'] ||
    req.headers['x-country-code'] ||
    ''
  ).trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(headerCode) && headerCode !== 'XX' && headerCode !== 'ZZ') {
    if (headerCode === 'IN') return 'India';
    if (headerCode === 'BD') return 'Bangladesh';
    if (headerCode === 'PK') return 'Pakistan';
    try {
      const resolved = REGION_DISPLAY?.of(headerCode);
      if (resolved) return resolved;
    } catch {
      // ignore
    }
    return headerCode;
  }
  const tz = typeof tzHint === 'string' ? tzHint.trim() : '';
  if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return 'India';
  if (tz === 'Asia/Dhaka') return 'Bangladesh';
  if (tz === 'Asia/Karachi') return 'Pakistan';
  return 'Other / Direct';
}

function resolveTrafficSourceFromInput(referrerRaw?: unknown, appHost?: string): string {
  const ref = typeof referrerRaw === 'string' ? referrerRaw.trim() : '';
  if (!ref) return 'Direct';
  try {
    const parsed = new URL(ref);
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    if (!host || (appHost && host === appHost.replace(/^www\./i, '').toLowerCase())) {
      return 'Direct';
    }
    if (host.includes('google.')) return 'google.com';
    if (host === 't.me' || host.endsWith('.t.me') || host.includes('telegram')) return 'Telegram';
    return host.slice(0, 40);
  } catch {
    return 'Direct';
  }
}

function recordAnalyticsEvent(params: {
  kind: 'visit' | 'error';
  dateKey: string;
  hour: number;
  deviceId?: string;
  country?: string;
  source?: string;
}): void {
  const rec = getOrCreateDailyAnalytics(params.dateKey);
  const now = Date.now();
  const safeHour = Number.isInteger(params.hour) && params.hour >= 0 && params.hour <= 23 ? params.hour : new Date().getUTCHours();

  if (params.kind === 'error') {
    rec.errors += 1;
    rec.updatedAtMs = now;
    scheduleSaveDailyAnalytics();
    return;
  }

  const devId = String(params.deviceId || '').trim();
  const dedupeKey = devId ? `${params.dateKey}::${devId}` : '';
  const lastVisitAt = dedupeKey ? (VISIT_DEDUPE_CACHE.get(dedupeKey) || 0) : 0;
  if (dedupeKey && now - lastVisitAt < 20 * 60_000) {
    return;
  }
  if (dedupeKey) {
    VISIT_DEDUPE_CACHE.set(dedupeKey, now);
    if (VISIT_DEDUPE_CACHE.size > 4000) {
      const oldest = VISIT_DEDUPE_CACHE.keys().next().value;
      if (oldest) VISIT_DEDUPE_CACHE.delete(oldest);
    }
  }

  rec.visits += 1;
  rec.hourlyVisits[safeHour] = (rec.hourlyVisits[safeHour] || 0) + 1;
  if (devId && !rec.uniqueVisitors.includes(devId)) {
    if (rec.uniqueVisitors.length < 2000) {
      rec.uniqueVisitors.push(devId);
    }
  }
  const cName = String(params.country || 'Other / Direct').slice(0, 60);
  rec.countries[cName] = (rec.countries[cName] || 0) + 1;
  const sName = String(params.source || 'Direct').slice(0, 60);
  rec.sources[sName] = (rec.sources[sName] || 0) + 1;
  rec.updatedAtMs = now;
  scheduleSaveDailyAnalytics();
}

function formatHourBucketLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${suffix}`;
}

function formatShortDateLabel(dateKey: string): string {
  try {
    const d = new Date(dateKey + 'T12:00:00Z');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  } catch {
    return dateKey;
  }
}

interface StoredDramaReply {
  id: string;
  text: string;
  authorName: string;
  authorEmail?: string | null;
  authorUid: string | null;
  deviceHash: string | null;
  isAdmin: boolean;
  isVerified: boolean;
  createdAtMs: number;
}

interface StoredDramaComment {
  id: string;
  dramaId: string;
  text: string;
  reaction?: string | null;
  authorName: string;
  authorEmail?: string | null;
  authorUid: string | null;
  deviceHash: string | null;
  isAdmin: boolean;
  isVerified: boolean;
  createdAtMs: number;
  replies?: StoredDramaReply[];
}

interface StoredLinkReport {
  id: string;
  dramaId: string;
  reason: string;
  episodeLabel: string | null;
  deviceHash: string | null;
  createdAtMs: number;
}

const DRAMA_COMMENTS = new Map<string, StoredDramaComment[]>();
const LINK_REPORTS: StoredLinkReport[] = [];
const COMMENT_POST_COOLDOWN = new Map<string, number>();
const LINK_REPORT_COOLDOWN = new Map<string, number>();
const VALID_DRAMA_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_COMMENT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_COMMENTS_PER_DRAMA = 2000;
const MAX_REPLIES_PER_COMMENT = 200;
const MAX_LINK_REPORTS = 200;
const MAX_COMMENT_TEXT_LEN = 1000;
const MAX_COMMENT_AUTHOR_LEN = 40;
const MAX_COMMENT_EMAIL_LEN = 120;
const COMMENT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ALLOWED_COMMENT_REACTIONS = new Set(['❤️', '🔥', '😭', '😂', '👏', '🍿', '😱', '👑', '✨']);
const COMMENT_COOLDOWN_MS = 2500;
const LINK_REPORT_COOLDOWN_MS = 15_000;

const COMMENT_CODE_RE = /(?:<\s*\/?\s*(?:script|iframe|object|embed|svg|img|style|link|meta|form|input|button|a|div|span)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon(?:error|load|click|mouseover|focus|blur|submit)\s*=|```)/i;
const COMMENT_LINK_RE = /(?:https?:\/\/|ftp:\/\/|\bwww\.[^\s]+|\b(?:t\.me|telegram\.me|bit\.ly|tinyurl\.com|goo\.gl|youtu\.be|wa\.me)\/\S*|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|in|co|xyz|me|tv|gg|cc|info|biz|site|online|shop|app|dev|live|club|link|store|fun|top|vip|pro|pk|bd|uk|us|ru|cn)(?:\/[^\s]*)?\b)/i;

function commentContainsCode(raw: string): boolean {
  return COMMENT_CODE_RE.test(raw);
}

function commentContainsLink(raw: string): boolean {
  return COMMENT_LINK_RE.test(raw);
}

function sanitizeCommentReaction(raw: unknown): string | null {
  const val = String(raw ?? '').trim();
  return ALLOWED_COMMENT_REACTIONS.has(val) ? val : null;
}

function hashCommentDeviceId(raw: string): string | null {
  const clean = String(raw || '').trim().slice(0, 128);
  if (!clean) return null;
  return crypto.createHash('sha256').update(`dn_comment_dev_v1:${clean}`).digest('hex').slice(0, 32);
}

function sanitizeCommentText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function sanitizeCommentAuthor(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_COMMENT_AUTHOR_LEN);
}

function sanitizeCommentEmail(raw: unknown): { email: string | null; invalid: boolean } {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .toLowerCase();
  if (!cleaned) return { email: null, invalid: false };
  if (cleaned.length > MAX_COMMENT_EMAIL_LEN || !COMMENT_EMAIL_RE.test(cleaned)) {
    return { email: null, invalid: true };
  }
  return { email: cleaned, invalid: false };
}

function loadDramaComments(): void {
  try {
    const parsed = readJsonFileWithBackup(DRAMA_COMMENTS_FILE);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [dramaId, list] of Object.entries(parsed)) {
      if (!VALID_DRAMA_ID_RE.test(dramaId) || !Array.isArray(list)) continue;
      const cleaned: StoredDramaComment[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = String((item as Record<string, unknown>).id || '').trim();
        const text = sanitizeCommentText((item as Record<string, unknown>).text).slice(0, MAX_COMMENT_TEXT_LEN);
        if (!VALID_COMMENT_ID_RE.test(id) || !text) continue;
        const rawReplies = Array.isArray((item as Record<string, unknown>).replies)
          ? ((item as Record<string, unknown>).replies as unknown[])
          : [];
        const replies: StoredDramaReply[] = [];
        for (const rItem of rawReplies) {
          if (!rItem || typeof rItem !== 'object') continue;
          const rObj = rItem as Record<string, unknown>;
          const rid = String(rObj.id || '').trim();
          const rText = sanitizeCommentText(rObj.text).slice(0, MAX_COMMENT_TEXT_LEN);
          if (!VALID_COMMENT_ID_RE.test(rid) || !rText) continue;
          const parsedReplyEmail = sanitizeCommentEmail(rObj.authorEmail);
          replies.push({
            id: rid,
            text: rText,
            authorName: sanitizeCommentAuthor(rObj.authorName) || 'Viewer',
            authorEmail: parsedReplyEmail.email,
            authorUid: typeof rObj.authorUid === 'string' && rObj.authorUid.trim()
              ? rObj.authorUid.trim().slice(0, 128)
              : null,
            deviceHash: typeof rObj.deviceHash === 'string' && rObj.deviceHash.trim()
              ? rObj.deviceHash.trim().slice(0, 64)
              : null,
            isAdmin: Boolean(rObj.isAdmin),
            isVerified: Boolean(rObj.isVerified),
            createdAtMs: Number(rObj.createdAtMs) || Date.now(),
          });
        }
        replies.sort((a, b) => a.createdAtMs - b.createdAtMs);
        const parsedCommentEmail = sanitizeCommentEmail((item as Record<string, unknown>).authorEmail);
        cleaned.push({
          id,
          dramaId,
          text,
          reaction: sanitizeCommentReaction((item as Record<string, unknown>).reaction),
          authorName: sanitizeCommentAuthor((item as Record<string, unknown>).authorName) || 'Viewer',
          authorEmail: parsedCommentEmail.email,
          authorUid: typeof (item as Record<string, unknown>).authorUid === 'string' && String((item as Record<string, unknown>).authorUid).trim()
            ? String((item as Record<string, unknown>).authorUid).trim().slice(0, 128)
            : null,
          deviceHash: typeof (item as Record<string, unknown>).deviceHash === 'string' && String((item as Record<string, unknown>).deviceHash).trim()
            ? String((item as Record<string, unknown>).deviceHash).trim().slice(0, 64)
            : null,
          isAdmin: Boolean((item as Record<string, unknown>).isAdmin),
          isVerified: Boolean((item as Record<string, unknown>).isVerified),
          createdAtMs: Number((item as Record<string, unknown>).createdAtMs) || Date.now(),
          replies: replies.slice(-MAX_REPLIES_PER_COMMENT),
        });
      }
      if (cleaned.length > 0) {
        cleaned.sort((a, b) => b.createdAtMs - a.createdAtMs);
        DRAMA_COMMENTS.set(dramaId, cleaned.slice(0, MAX_COMMENTS_PER_DRAMA));
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function saveDramaComments(): void {
  try {
    const out: Record<string, StoredDramaComment[]> = {};
    for (const [dramaId, list] of DRAMA_COMMENTS.entries()) {
      if (list.length > 0) {
        out[dramaId] = list.slice(0, MAX_COMMENTS_PER_DRAMA);
      }
    }
    writeJsonFileWithBackup(DRAMA_COMMENTS_FILE, out, false);
  } catch (err) {
    console.error('[comments] Failed to persist drama comments:', err);
  }
}

function formatPublicDramaReply(
  r: StoredDramaReply,
  isViewerAdmin: boolean
) {
  return {
    id: r.id,
    text: r.text,
    authorName: r.isAdmin && !isViewerAdmin ? 'Admin' : r.authorName,
    ...(isViewerAdmin && r.authorEmail ? { authorEmail: r.authorEmail } : {}),
    isAdmin: r.isAdmin,
    isVerified: r.isVerified,
    createdAtMs: r.createdAtMs,
    canDelete: isViewerAdmin,
  };
}

function formatPublicDramaComment(
  c: StoredDramaComment,
  viewerUser: VerifiedFirebaseUser | null
) {
  const isViewerAdmin = isVerifiedAdminUser(viewerUser);
  const rawReplies = Array.isArray(c.replies) ? c.replies : [];
  return {
    id: c.id,
    dramaId: c.dramaId,
    text: c.text,
    ...(c.reaction ? { reaction: c.reaction } : {}),
    authorName: c.isAdmin && !isViewerAdmin ? 'Admin' : c.authorName,
    ...(isViewerAdmin && c.authorEmail ? { authorEmail: c.authorEmail } : {}),
    isAdmin: c.isAdmin,
    isVerified: c.isVerified,
    createdAtMs: c.createdAtMs,
    canDelete: isViewerAdmin,
    replies: rawReplies.map((r) => formatPublicDramaReply(r, isViewerAdmin)),
  };
}

function loadLinkReports(): void {
  try {
    const parsed = readJsonFileWithBackup(LINK_REPORTS_FILE);
    if (!Array.isArray(parsed)) return;
    LINK_REPORTS.length = 0;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = String(obj.id || '').trim();
      const dramaId = String(obj.dramaId || '').trim();
      if (!VALID_COMMENT_ID_RE.test(id) || !VALID_DRAMA_ID_RE.test(dramaId)) continue;
      LINK_REPORTS.push({
        id,
        dramaId,
        reason: sanitizeCommentText(obj.reason).slice(0, 240) || 'Broken or dead video link',
        episodeLabel: typeof obj.episodeLabel === 'string' && obj.episodeLabel.trim()
          ? sanitizeCommentAuthor(obj.episodeLabel).slice(0, 40)
          : null,
        deviceHash: typeof obj.deviceHash === 'string' && obj.deviceHash.trim()
          ? obj.deviceHash.trim().slice(0, 64)
          : null,
        createdAtMs: Number(obj.createdAtMs) || Date.now(),
      });
    }
    LINK_REPORTS.sort((a, b) => b.createdAtMs - a.createdAtMs);
    if (LINK_REPORTS.length > MAX_LINK_REPORTS) LINK_REPORTS.length = MAX_LINK_REPORTS;
  } catch {
    // Ignore malformed store
  }
}

function saveLinkReports(): void {
  try {
    writeJsonFileWithBackup(LINK_REPORTS_FILE, LINK_REPORTS.slice(0, MAX_LINK_REPORTS), false);
  } catch (err) {
    console.error('[reports] Failed to persist link reports:', err);
  }
}

const DRAMA_VIEW_COUNTS = new Map<string, number>();
const DRAMA_VIEW_DEDUPE = new Map<string, number>();
let dramaViewsSaveTimer: NodeJS.Timeout | null = null;
const DRAMA_VIEW_DEDUPE_MS = 30 * 60_000;

function loadDramaViews(): void {
  try {
    if (!fs.existsSync(DRAMA_VIEWS_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(DRAMA_VIEWS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [dramaId, rawCount] of Object.entries(parsed)) {
      if (!VALID_DRAMA_ID_RE.test(dramaId)) continue;
      const n = Math.floor(Number(rawCount) || 0);
      if (n > 0) {
        DRAMA_VIEW_COUNTS.set(dramaId, Math.min(n, 100_000_000));
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function scheduleSaveDramaViews(): void {
  if (dramaViewsSaveTimer) return;
  dramaViewsSaveTimer = setTimeout(() => {
    dramaViewsSaveTimer = null;
    ensurePushStoreDir();
    try {
      const out: Record<string, number> = {};
      for (const [dramaId, count] of DRAMA_VIEW_COUNTS.entries()) {
        if (count > 0) out[dramaId] = count;
      }
      const tmpFile = `${DRAMA_VIEWS_FILE}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(out), 'utf8');
      fs.renameSync(tmpFile, DRAMA_VIEWS_FILE);
    } catch {
      // Ignore write failures
    }
  }, 800);
}

const USER_AVATARS = new Map<string, string>();
const MAX_USER_AVATAR_BYTES = 65_536;
const VALID_AVATAR_UID_RE = /^[a-zA-Z0-9:_-]{4,128}$/;
const VALID_AVATAR_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/;

function sanitizeUserAvatarDataUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 92_000) return null;
  const match = VALID_AVATAR_DATA_URL_RE.exec(trimmed);
  if (!match) return null;
  const mimeSubtype = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
  const base64Body = match[2];
  if (!base64Body || base64Body.length % 4 === 1) return null;
  const estimatedBytes = Math.floor((base64Body.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_USER_AVATAR_BYTES) return null;
  return `data:image/${mimeSubtype};base64,${base64Body}`;
}

function loadUserAvatars(): void {
  try {
    const parsed = readJsonFileWithBackup(USER_AVATARS_FILE);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    USER_AVATARS.clear();
    for (const [uid, rawUrl] of Object.entries(parsed)) {
      if (!VALID_AVATAR_UID_RE.test(uid)) continue;
      const cleanUrl = sanitizeUserAvatarDataUrl(rawUrl);
      if (cleanUrl) {
        USER_AVATARS.set(uid, cleanUrl);
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function saveUserAvatars(): void {
  try {
    const out: Record<string, string> = {};
    for (const [uid, url] of USER_AVATARS.entries()) {
      out[uid] = url;
    }
    writeJsonFileWithBackup(USER_AVATARS_FILE, out, false);
  } catch (err) {
    console.error('[avatars] Failed to persist user avatars:', err);
  }
}

interface ShareLinkRecord {
  code: string;
  dramaId: string;
  episodeId: string;
  title: string;
  createdAt: number;
}

interface PendingInstallShareRecord {
  code: string;
  dramaId: string;
  episodeId: string;
  expiresAt: number;
}

const VALID_SHARE_CODE_RE = /^[a-zA-Z0-9_-]{4,240}$/;
const MAX_SHARE_LINKS = 5000;
const MAX_PENDING_INSTALL_SHARES = 500;
const PENDING_INSTALL_TTL_MS = 2 * 60 * 60 * 1000;
const SHARE_LINKS_BY_CODE = new Map<string, ShareLinkRecord>();
const SHARE_CODE_BY_TARGET = new Map<string, string>();
const DRAMA_TITLE_BY_ID = new Map<string, string>();
const DRAMA_TITLE_MISS_TS = new Map<string, number>();
const PENDING_INSTALL_SHARES = new Map<string, PendingInstallShareRecord>();

function makeShareTargetKey(dramaId: string, episodeId: string): string {
  return `${dramaId}::${episodeId || ''}`;
}

function encodeShareToken(dramaId: string, episodeId = ''): string {
  const cleanDrama = String(dramaId || '').trim();
  const cleanEp = String(episodeId || '').trim();
  const dMatch = cleanDrama.match(/^drama_(\d{10,15})_([a-zA-Z0-9]{1,16})$/);
  if (dMatch) {
    const dTs36 = Number(dMatch[1]).toString(36);
    const dRand = dMatch[2];
    if (!cleanEp) {
      return `d_${dTs36}_${dRand}`;
    }
    const eMatch = cleanEp.match(/^ep_(\d{10,15})_(\d{1,5})_([a-zA-Z0-9]{1,16})$/);
    if (eMatch) {
      const eTs36 = Number(eMatch[1]).toString(36);
      const eIdx36 = Number(eMatch[2]).toString(36);
      const eRand = eMatch[3];
      return `e_${dTs36}_${dRand}_${eTs36}_${eIdx36}_${eRand}`;
    }
  }
  const raw = cleanEp ? `${cleanDrama}\n${cleanEp}` : cleanDrama;
  const b64 = Buffer.from(raw, 'utf8').toString('base64url');
  return `x_${b64}`;
}

function decodeShareToken(token: string): { dramaId: string; episodeId: string } | null {
  const clean = String(token || '').trim();
  if (!clean) return null;
  if (clean.startsWith('d_')) {
    const m = clean.match(/^d_([a-z0-9]{6,12})_([a-zA-Z0-9]{1,16})$/);
    if (!m) return null;
    const ts = parseInt(m[1], 36);
    if (!Number.isFinite(ts) || ts < 1_000_000_000_000) return null;
    const dramaId = `drama_${ts}_${m[2]}`;
    return VALID_DRAMA_ID_RE.test(dramaId) ? { dramaId, episodeId: '' } : null;
  }
  if (clean.startsWith('e_')) {
    const m = clean.match(/^e_([a-z0-9]{6,12})_([a-zA-Z0-9]{1,16})_([a-z0-9]{6,12})_([a-z0-9]{1,5})_([a-zA-Z0-9]{1,16})$/);
    if (!m) return null;
    const dTs = parseInt(m[1], 36);
    const eTs = parseInt(m[3], 36);
    const eIdx = parseInt(m[4], 36);
    if (!Number.isFinite(dTs) || !Number.isFinite(eTs) || !Number.isFinite(eIdx)) return null;
    const dramaId = `drama_${dTs}_${m[2]}`;
    const episodeId = `ep_${eTs}_${eIdx}_${m[5]}`;
    return VALID_DRAMA_ID_RE.test(dramaId) && VALID_DRAMA_ID_RE.test(episodeId)
      ? { dramaId, episodeId }
      : null;
  }
  if (clean.startsWith('x_') && clean.length > 3) {
    try {
      const decoded = Buffer.from(clean.slice(2), 'base64url').toString('utf8');
      const parts = decoded.split('\n');
      if (parts.length > 2) return null;
      const dramaId = String(parts[0] || '').trim();
      const episodeId = String(parts[1] || '').trim();
      if (!VALID_DRAMA_ID_RE.test(dramaId)) return null;
      if (episodeId && !VALID_DRAMA_ID_RE.test(episodeId)) return null;
      return { dramaId, episodeId };
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchDramaTitleFromFirestoreIfNeeded(dramaId: string): Promise<string> {
  if (!dramaId || !VALID_DRAMA_ID_RE.test(dramaId)) return '';
  const cached = DRAMA_TITLE_BY_ID.get(dramaId);
  if (cached) return cached;
  const missTs = DRAMA_TITLE_MISS_TS.get(dramaId) || 0;
  if (missTs && Date.now() - missTs < 60_000) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const url = `https://firestore.googleapis.com/v1/projects/dramanitam-92097/databases/(default)/documents/dramas/${encodeURIComponent(dramaId)}?mask.fieldPaths=title`;
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      DRAMA_TITLE_MISS_TS.set(dramaId, Date.now());
      return '';
    }
    const json = (await resp.json()) as { fields?: { title?: { stringValue?: string } } };
    const title = String(json?.fields?.title?.stringValue || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
    if (title) {
      DRAMA_TITLE_BY_ID.set(dramaId, title);
    } else {
      DRAMA_TITLE_MISS_TS.set(dramaId, Date.now());
    }
    return title;
  } catch {
    DRAMA_TITLE_MISS_TS.set(dramaId, Date.now());
    return '';
  } finally {
    clearTimeout(timer);
  }
}

function hashClientIpForShare(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  const rawIp = Array.isArray(xff)
    ? String(xff[0] || '')
    : String(xff || req.socket.remoteAddress || req.ip || 'unknown');
  const firstIp = rawIp.split(',')[0].trim() || 'unknown';
  const salt = process.env.SHARE_IP_SALT || VAPID_KEYS?.privateKey || 'dramanitam-share-salt';
  return crypto.createHash('sha256').update(`${salt}:${firstIp}`).digest('hex').slice(0, 32);
}

function loadShareLinks(): void {
  try {
    const parsed = readJsonFileWithBackup(SHARE_LINKS_FILE);
    if (!Array.isArray(parsed)) return;
    SHARE_LINKS_BY_CODE.clear();
    SHARE_CODE_BY_TARGET.clear();
    DRAMA_TITLE_BY_ID.clear();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<ShareLinkRecord>;
      const code = String(rec.code || '').trim();
      const dramaId = String(rec.dramaId || '').trim();
      const episodeId = String(rec.episodeId || '').trim();
      const title = String(rec.title || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
      const createdAt = Number(rec.createdAt) || Date.now();
      if (!VALID_SHARE_CODE_RE.test(code) || !VALID_DRAMA_ID_RE.test(dramaId)) continue;
      if (episodeId && !VALID_DRAMA_ID_RE.test(episodeId)) continue;
      const clean: ShareLinkRecord = { code, dramaId, episodeId, title, createdAt };
      SHARE_LINKS_BY_CODE.set(code, clean);
      SHARE_CODE_BY_TARGET.set(makeShareTargetKey(dramaId, episodeId), code);
      if (title) {
        DRAMA_TITLE_BY_ID.set(dramaId, title);
      }
    }
  } catch {
    // Ignore malformed store
  }
}

function saveShareLinks(): void {
  try {
    const all = Array.from(SHARE_LINKS_BY_CODE.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_SHARE_LINKS);
    writeJsonFileWithBackup(SHARE_LINKS_FILE, all, false);
  } catch (err) {
    console.error('[share] Failed to persist share links:', err);
  }
}

function createOrGetShortShareLink(dramaId: string, episodeId: string, title: string): ShareLinkRecord {
  const cleanTitle = title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
  if (cleanTitle) {
    DRAMA_TITLE_BY_ID.set(dramaId, cleanTitle);
  }
  const code = encodeShareToken(dramaId, episodeId);
  const existing = SHARE_LINKS_BY_CODE.get(code);
  if (existing) {
    if (cleanTitle && cleanTitle !== existing.title) {
      existing.title = cleanTitle;
      saveShareLinks();
    }
    return existing;
  }

  const record: ShareLinkRecord = {
    code,
    dramaId,
    episodeId,
    title: cleanTitle || DRAMA_TITLE_BY_ID.get(dramaId) || '',
    createdAt: Date.now(),
  };
  SHARE_LINKS_BY_CODE.set(code, record);
  SHARE_CODE_BY_TARGET.set(makeShareTargetKey(dramaId, episodeId), code);
  saveShareLinks();
  return record;
}

function resolveShareTarget(codeOrId: string, fallbackEpId = ''): ShareLinkRecord | null {
  const clean = String(codeOrId || '').trim();
  if (!clean) return null;
  const byCode = SHARE_LINKS_BY_CODE.get(clean);
  if (byCode) {
    if (!byCode.title && DRAMA_TITLE_BY_ID.has(byCode.dramaId)) {
      return { ...byCode, title: DRAMA_TITLE_BY_ID.get(byCode.dramaId) || '' };
    }
    return byCode;
  }
  const decodedToken = decodeShareToken(clean);
  if (decodedToken) {
    const cleanEp = decodedToken.episodeId || (fallbackEpId && VALID_DRAMA_ID_RE.test(fallbackEpId) ? fallbackEpId : '');
    return {
      code: clean,
      dramaId: decodedToken.dramaId,
      episodeId: cleanEp,
      title: DRAMA_TITLE_BY_ID.get(decodedToken.dramaId) || '',
      createdAt: 0,
    };
  }
  // Reject unknown 6-char legacy random codes so we never treat a missing short code as a fake dramaId.
  if (/^[a-hjkmnp-z2-9]{6}$/.test(clean)) {
    return null;
  }
  if (VALID_DRAMA_ID_RE.test(clean)) {
    const cleanEp = fallbackEpId && VALID_DRAMA_ID_RE.test(fallbackEpId) ? fallbackEpId : '';
    return {
      code: '',
      dramaId: clean,
      episodeId: cleanEp,
      title: DRAMA_TITLE_BY_ID.get(clean) || '',
      createdAt: 0,
    };
  }
  return null;
}

function prunePendingInstallShares(): void {
  const now = Date.now();
  for (const [k, v] of PENDING_INSTALL_SHARES.entries()) {
    if (!v || v.expiresAt <= now) {
      PENDING_INSTALL_SHARES.delete(k);
    }
  }
  if (PENDING_INSTALL_SHARES.size > MAX_PENDING_INSTALL_SHARES) {
    const sorted = Array.from(PENDING_INSTALL_SHARES.entries()).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    const excess = sorted.length - MAX_PENDING_INSTALL_SHARES;
    for (let i = 0; i < excess; i++) {
      PENDING_INSTALL_SHARES.delete(sorted[i][0]);
    }
  }
}

function loadPendingInstallShares(): void {
  try {
    const parsed = readJsonFileWithBackup(PENDING_INSTALL_SHARES_FILE);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    PENDING_INSTALL_SHARES.clear();
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as Partial<PendingInstallShareRecord>;
      if (!rec.dramaId || !VALID_DRAMA_ID_RE.test(rec.dramaId)) continue;
      if (rec.episodeId && !VALID_DRAMA_ID_RE.test(rec.episodeId)) continue;
      const expiresAt = Number(rec.expiresAt) || 0;
      if (expiresAt <= now) continue;
      PENDING_INSTALL_SHARES.set(k, {
        code: typeof rec.code === 'string' && VALID_SHARE_CODE_RE.test(rec.code) ? rec.code : '',
        dramaId: rec.dramaId,
        episodeId: rec.episodeId || '',
        expiresAt,
      });
    }
  } catch {
    // Ignore malformed store
  }
}

function savePendingInstallShares(): void {
  try {
    prunePendingInstallShares();
    const out: Record<string, PendingInstallShareRecord> = {};
    for (const [k, v] of PENDING_INSTALL_SHARES.entries()) {
      out[k] = v;
    }
    writeJsonFileWithBackup(PENDING_INSTALL_SHARES_FILE, out, false);
  } catch {
    // Non-fatal
  }
}

function recordPendingInstallShare(req: Request, target: { code?: string; dramaId: string; episodeId?: string }): void {
  if (!VALID_DRAMA_ID_RE.test(target.dramaId)) return;
  const ep = target.episodeId && VALID_DRAMA_ID_RE.test(target.episodeId) ? target.episodeId : '';
  const code = target.code && VALID_SHARE_CODE_RE.test(target.code) ? target.code : '';
  const key = hashClientIpForShare(req);
  PENDING_INSTALL_SHARES.set(key, {
    code,
    dramaId: target.dramaId,
    episodeId: ep,
    expiresAt: Date.now() + PENDING_INSTALL_TTL_MS,
  });
  savePendingInstallShares();
}

const VAPID_KEYS = loadOrCreateVapidKeys();
webpush.setVapidDetails(VAPID_KEYS.subject, VAPID_KEYS.publicKey, VAPID_KEYS.privateKey);
loadStoredPushSubscriptions();
loadRecentNotifications();
loadRegisteredUsers();
loadDailyAnalytics();
loadDramaComments();
loadShareLinks();
loadPendingInstallShares();
loadLinkReports();
loadDramaViews();
loadUserAvatars();

interface CatalogCacheSnapshot {
  updatedAtMs: number;
  dramas: Array<Record<string, unknown>>;
  episodes: Array<Record<string, unknown>>;
  adSlots: Record<string, Record<string, unknown>>;
}

const CATALOG_REFRESH_INTERVAL_MS = 15 * 60_000;
const CATALOG_QUOTA_BACKOFF_MS = 5 * 60_000;
let CATALOG_CACHE: CatalogCacheSnapshot = { updatedAtMs: 0, dramas: [], episodes: [], adSlots: {} };
let catalogRefreshInflight: Promise<boolean> | null = null;
let catalogLastAttemptMs = 0;
let catalogQuotaCooldownUntilMs = 0;

function syncShareTitlesFromCatalogCache(): void {
  for (const d of CATALOG_CACHE.dramas) {
    const id = typeof d.id === 'string' ? d.id : '';
    const title = typeof d.title === 'string' ? d.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100) : '';
    if (id && title && !id.startsWith('sys_')) {
      DRAMA_TITLE_BY_ID.set(id, title);
    }
  }
}

function loadCatalogCache(): void {
  try {
    const parsed = readJsonFileWithBackup(CATALOG_CACHE_FILE);
    if (!parsed || typeof parsed !== 'object') return;
    const obj = parsed as Partial<CatalogCacheSnapshot>;
    const dramas = Array.isArray(obj.dramas) ? obj.dramas.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && typeof (d as { id?: unknown }).id === 'string')) : [];
    const episodes = Array.isArray(obj.episodes) ? obj.episodes.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string')) : [];
    const adSlots = obj.adSlots && typeof obj.adSlots === 'object' && !Array.isArray(obj.adSlots) ? (obj.adSlots as Record<string, Record<string, unknown>>) : {};
    CATALOG_CACHE = {
      updatedAtMs: Number(obj.updatedAtMs) || Date.now(),
      dramas: dramas.slice(0, 500),
      episodes: episodes.slice(0, 2000),
      adSlots,
    };
    syncShareTitlesFromCatalogCache();
  } catch {
    // Ignore corrupt catalog cache
  }
}

function saveCatalogCache(): void {
  try {
    writeJsonFileWithBackup(CATALOG_CACHE_FILE, CATALOG_CACHE, false);
  } catch (err) {
    console.error('[catalog] Failed to persist catalog cache:', err);
  }
}

function decodeFirestoreRestValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return null;
  const v = val as Record<string, unknown>;
  if ('stringValue' in v) return String(v.stringValue ?? '');
  if ('integerValue' in v) {
    const n = Number(v.integerValue);
    return Number.isFinite(n) ? n : 0;
  }
  if ('doubleValue' in v) {
    const n = Number(v.doubleValue);
    return Number.isFinite(n) ? n : 0;
  }
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) {
    const ms = Date.parse(String(v.timestampValue || ''));
    return Number.isFinite(ms) ? ms : 0;
  }
  if ('arrayValue' in v && v.arrayValue && typeof v.arrayValue === 'object') {
    const arr = (v.arrayValue as { values?: unknown[] }).values;
    return Array.isArray(arr) ? arr.map(decodeFirestoreRestValue) : [];
  }
  if ('mapValue' in v && v.mapValue && typeof v.mapValue === 'object') {
    const fields = (v.mapValue as { fields?: Record<string, unknown> }).fields;
    const out: Record<string, unknown> = {};
    if (fields && typeof fields === 'object') {
      for (const [k, fv] of Object.entries(fields)) {
        out[k] = decodeFirestoreRestValue(fv);
      }
    }
    return out;
  }
  return null;
}

function decodeFirestoreRestDoc(docObj: unknown): Record<string, unknown> | null {
  if (!docObj || typeof docObj !== 'object') return null;
  const raw = docObj as { name?: string; fields?: Record<string, unknown> };
  const name = String(raw.name || '');
  const id = name.split('/').pop() || '';
  if (!id) return null;
  const out: Record<string, unknown> = { id };
  if (raw.fields && typeof raw.fields === 'object') {
    for (const [k, fv] of Object.entries(raw.fields)) {
      const decoded = decodeFirestoreRestValue(fv);
      if (k === 'createdAt' && typeof decoded === 'number') {
        out.createdAtMs = decoded;
      } else if (k === 'updatedAt' && typeof decoded === 'number') {
        out.updatedAtMs = decoded;
      } else {
        out[k] = decoded;
      }
    }
  }
  return out;
}

async function fetchFirestoreRestCollection(collectionName: string, maxDocs: number): Promise<{ ok: boolean; quotaExceeded: boolean; docs: Array<Record<string, unknown>> }> {
  const docs: Array<Record<string, unknown>> = [];
  let pageToken = '';
  const baseUrl = `https://firestore.googleapis.com/v1/projects/dramanitam-92097/databases/(default)/documents/${encodeURIComponent(collectionName)}`;
  for (let page = 0; page < 8 && docs.length < maxDocs; page++) {
    const pageSize = Math.min(300, maxDocs - docs.length);
    const qs = new URLSearchParams({ pageSize: String(pageSize) });
    if (pageToken) qs.set('pageToken', pageToken);
    const resp = await fetch(`${baseUrl}?${qs.toString()}`, { signal: AbortSignal.timeout(8000) });
    if (resp.status === 429) {
      return { ok: false, quotaExceeded: true, docs: [] };
    }
    if (!resp.ok) {
      return { ok: false, quotaExceeded: false, docs: [] };
    }
    const data = (await resp.json()) as { documents?: unknown[]; nextPageToken?: string };
    const batch = Array.isArray(data.documents) ? data.documents : [];
    for (const item of batch) {
      const decoded = decodeFirestoreRestDoc(item);
      if (decoded) docs.push(decoded);
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : '';
    if (!pageToken || batch.length === 0) break;
  }
  return { ok: true, quotaExceeded: false, docs };
}

async function refreshCatalogCacheFromFirestore(force = false): Promise<boolean> {
  const now = Date.now();
  if (!force) {
    if (now < catalogQuotaCooldownUntilMs) return false;
    if (CATALOG_CACHE.dramas.length > 0 && now - CATALOG_CACHE.updatedAtMs < CATALOG_REFRESH_INTERVAL_MS) {
      return false;
    }
    if (now - catalogLastAttemptMs < 30_000) {
      return false;
    }
  }
  if (catalogRefreshInflight) {
    return catalogRefreshInflight;
  }
  catalogLastAttemptMs = now;
  catalogRefreshInflight = (async () => {
    try {
      const [dramasRes, episodesRes, adSlotsRes] = await Promise.all([
        fetchFirestoreRestCollection('dramas', 300),
        fetchFirestoreRestCollection('episodes', 1500),
        fetchFirestoreRestCollection('adSlots', 20),
      ]);
      if (dramasRes.quotaExceeded || episodesRes.quotaExceeded || adSlotsRes.quotaExceeded) {
        catalogQuotaCooldownUntilMs = Date.now() + CATALOG_QUOTA_BACKOFF_MS;
        return false;
      }
      if (!dramasRes.ok) {
        return false;
      }
      const nextAdSlots: Record<string, Record<string, unknown>> = {};
      if (adSlotsRes.ok) {
        for (const slot of adSlotsRes.docs) {
          const sid = typeof slot.id === 'string' ? slot.id : '';
          if (sid) nextAdSlots[sid] = slot;
        }
      } else {
        Object.assign(nextAdSlots, CATALOG_CACHE.adSlots);
      }
      CATALOG_CACHE = {
        updatedAtMs: Date.now(),
        dramas: dramasRes.docs,
        episodes: episodesRes.ok ? episodesRes.docs : CATALOG_CACHE.episodes,
        adSlots: nextAdSlots,
      };
      catalogQuotaCooldownUntilMs = 0;
      syncShareTitlesFromCatalogCache();
      saveCatalogCache();
      return true;
    } catch {
      return false;
    } finally {
      catalogRefreshInflight = null;
    }
  })();
  return catalogRefreshInflight;
}

loadCatalogCache();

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
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
        providerUserInfo?: Array<{
          providerId?: string;
          email?: string;
          displayName?: string;
        }>;
      }>;
    };
    const u = data?.users?.[0];
    const providerList = Array.isArray(u?.providerUserInfo) ? u.providerUserInfo : [];
    const resolvedEmail = String(
      u?.email ||
      providerList.find((p) => typeof p?.email === 'string' && p.email.trim())?.email ||
      ''
    ).trim();
    if (!u?.localId || !resolvedEmail) return null;
    const resolvedDisplayName = String(
      u.displayName ||
      providerList.find((p) => typeof p?.displayName === 'string' && p.displayName.trim())?.displayName ||
      ''
    ).trim();
    const hasGoogleProvider = providerList.some((p) => String(p?.providerId || '').toLowerCase() === 'google.com');
    const verified: VerifiedFirebaseUser = {
      uid: String(u.localId),
      email: resolvedEmail,
      emailVerified: Boolean(u.emailVerified),
      displayName: resolvedDisplayName ? resolvedDisplayName.slice(0, 80) : undefined,
      provider: hasGoogleProvider ? 'google' : 'auth',
      expiresAt: Date.now() + 5 * 60_000,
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
  'terabox.fun',
  'www.terabox.fun',
  'terabox.club',
  'www.terabox.club',
  'terafileshare.com',
  'www.terafileshare.com',
  'terasharefile.com',
  'www.terasharefile.com',
  'teraboxfiles.com',
  'www.teraboxfiles.com',
  '4funbox.co',
  'www.4funbox.co',
  '1024-terabox.com',
  'www.1024-terabox.com',
  'teraboxlink.in',
  'www.teraboxlink.in',
  'teraboxurl.net',
  'www.teraboxurl.net',
  'teraboxshare.net',
  'www.teraboxshare.net',
]);

const API_HOST_CANDIDATES = [
  'www.1024terabox.com',
  'www.terabox.com',
  'www.1024tera.com',
  'dm.1024terabox.com',
  'dm.terabox.com',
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

interface CachedFirstChunkEntry {
  buffer: Buffer;
  contentType: string;
  totalSize: number;
  createdAt: number;
}

const STREAM_CACHE = new Map<string, CachedStreamEntry>();
const HLS_CACHE = new Map<string, CachedHlsEntry>();
const RESOLVE_CACHE = new Map<string, CachedResolveEntry>();
const RESOLVE_INFLIGHT = new Map<string, Promise<ResolvedTeraBoxPayload>>();
const DNS_PUBLIC_HOST_CACHE = new Map<string, number>();
const SEG_PREFETCH_CACHE = new Map<string, CachedSegmentEntry>();
const SEG_PREFETCH_INFLIGHT = new Map<string, Promise<CachedSegmentEntry | null>>();
const STREAM_FIRST_CHUNK_CACHE = new Map<string, CachedFirstChunkEntry>();

const STREAM_TTL_MS = 4 * 60 * 60 * 1000;
const RESOLVE_STREAM_TTL_MS = 30 * 60 * 1000;
const RESOLVE_EMBED_TTL_MS = 90 * 1000;
const DNS_TTL_MS = 5 * 60 * 1000;
const SEG_PREFETCH_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_SIZE = 200;
const MAX_SEG_PREFETCH_ITEMS = 48;
const MAX_SEG_PREFETCH_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_SEG_CACHE_BYTES = 4 * 1024 * 1024;
const STREAM_FIRST_CHUNK_BYTES = 512 * 1024;
const MAX_FIRST_CHUNK_ITEMS = 32;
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

  for (const [chunkId, chunk] of STREAM_FIRST_CHUNK_CACHE.entries()) {
    if (now - chunk.createdAt > SEG_PREFETCH_TTL_MS) {
      STREAM_FIRST_CHUNK_CACHE.delete(chunkId);
    }
  }
  while (STREAM_FIRST_CHUNK_CACHE.size > MAX_FIRST_CHUNK_ITEMS) {
    const oldestKey = STREAM_FIRST_CHUNK_CACHE.keys().next().value;
    if (!oldestKey) break;
    STREAM_FIRST_CHUNK_CACHE.delete(oldestKey);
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
  options: RequestInit & {
    maxRedirects?: number;
    requireTeraBoxHost?: boolean;
    timeoutMs?: number;
    forwardCookies?: boolean;
  } = {}
): Promise<{ response: globalThis.Response; finalUrl: string; setCookies: string[] }> {
  const maxRedirects = options.maxRedirects ?? 6;
  const requireTeraBoxHost = options.requireTeraBoxHost ?? false;
  const timeoutMs = options.timeoutMs ?? 15000;
  const forwardCookies = options.forwardCookies ?? false;
  let currentUrl = initialUrl;
  const collectedCookies: string[] = [];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertPublicHttpUrl(currentUrl, requireTeraBoxHost);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const requestHeaders = new Headers(options.headers || {});
    if (forwardCookies && collectedCookies.length > 0) {
      const merged = mergeCookieStrings(requestHeaders.get('cookie') || undefined, collectedCookies);
      if (merged) {
        requestHeaders.set('cookie', merged);
      }
    }

    let res: globalThis.Response;
    try {
      res = await fetch(validated.toString(), {
        ...options,
        headers: requestHeaders,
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

function getVideoLanguagePriority(item: ShareFileCandidate): number {
  const hay = `${item.filename || ''} ${item.path || ''}`;
  if (/\b(?:hindi|हिन्दी)\b|(?:^|[\[\(\._\s-])(hi|hin)(?:$|[\]\)\._\s-])/i.test(hay)) {
    return 10000;
  }
  if (/\b(?:dual[\s._-]*audio|multi[\s._-]*audio)\b/i.test(hay)) {
    return 2000;
  }
  return 0;
}

function getVideoQualityPriority(item: ShareFileCandidate): number {
  const hay = `${item.filename || ''} ${item.path || ''}`;
  if (/\b(?:2160p|4k|uhd)\b/i.test(hay)) return 400;
  if (/\b(?:1080p|fhd)\b/i.test(hay)) return 300;
  if (/\b(?:720p|hd)\b/i.test(hay)) return 200;
  if (/\b480p\b/i.test(hay)) return 100;
  if (/\b360p\b/i.test(hay)) return 50;
  return 0;
}

function getAllVideoFiles(items: ShareFileCandidate[]): ShareFileCandidate[] {
  const files = items.filter((item) => !item.isDir && item.fsId);
  const videos = files.filter(
    (item) => VIDEO_EXT_RE.test(item.filename) || item.category === 1
  );
  const pool = videos.length > 0 ? videos : files;
  return [...pool].sort((a, b) => {
    const langDiff = getVideoLanguagePriority(b) - getVideoLanguagePriority(a);
    if (langDiff !== 0) return langDiff;
    return a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' });
  });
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
    const topLang = getVideoLanguagePriority(orderedVideos[0]);
    const sameLangPool = orderedVideos.filter((v) => getVideoLanguagePriority(v) === topLang);
    // When multiple non-episodic quality variants exist for the same language (e.g. Movie 720p vs 1080p), pick highest resolution
    if (sameLangPool.length > 1 && sameLangPool.length <= 4) {
      const stripQual = (name: string) =>
        name
          .replace(/\b(?:2160p|4k|uhd|1080p|fhd|720p|hd|480p|360p)\b/gi, '')
          .replace(/[\[\(\]\)\._\s-]+/g, ' ')
          .trim()
          .toLowerCase();
      const firstBase = stripQual(sameLangPool[0].filename);
      if (firstBase && sameLangPool.every((v) => stripQual(v.filename) === firstBase)) {
        const bestQuality = [...sameLangPool].sort(
          (a, b) =>
            getVideoQualityPriority(b) - getVideoQualityPriority(a) ||
            (b.size || 0) - (a.size || 0)
        );
        return bestQuality[0] || orderedVideos[0];
      }
    }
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

function isHlsPlaylistUrl(urlStr: string): boolean {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr, 'https://localhost');
    if (u.pathname.toLowerCase().endsWith('.m3u8')) return true;
    const fmt = (u.searchParams.get('format') || u.searchParams.get('type') || '').toLowerCase();
    return fmt === 'm3u8' || fmt === 'hls';
  } catch {
    return urlStr.split(/[?#]/)[0].toLowerCase().endsWith('.m3u8');
  }
}

function sortMasterM3u8VariantsByQuality(rawM3u8: string): string {
  if (!rawM3u8 || !rawM3u8.includes('#EXT-X-STREAM-INF')) return rawM3u8;

  const lines = rawM3u8.split(/\r?\n/);
  const headerLines: string[] = [];
  const variantBlocks: Array<{
    infLine: string;
    uriLine: string;
    effectiveHeight: number;
    bandwidth: number;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
      const infLine = line;
      const nextLine = lines[i + 1] ?? '';
      const resMatch = trimmed.match(/RESOLUTION=(\d+)x(\d+)/i);
      const bwMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
      const w = resMatch?.[1] ? Number(resMatch[1]) || 0 : 0;
      const h = resMatch?.[2] ? Number(resMatch[2]) || 0 : 0;
      // For cinematic widescreen (e.g. 1280x538), treat effective height as 720p
      const effectiveHeight = Math.max(h, Math.round(w / 1.777));
      const bandwidth = bwMatch?.[1] ? Number(bwMatch[1]) || 0 : 0;

      variantBlocks.push({
        infLine,
        uriLine: nextLine,
        effectiveHeight,
        bandwidth,
      });
      i += 2;
    } else {
      headerLines.push(line);
      i += 1;
    }
  }

  if (variantBlocks.length <= 1) return rawM3u8;

  variantBlocks.sort((a, b) => b.effectiveHeight - a.effectiveHeight || b.bandwidth - a.bandwidth);

  while (headerLines.length > 0 && !headerLines[headerLines.length - 1].trim()) {
    headerLines.pop();
  }

  const result: string[] = [...headerLines];
  for (const v of variantBlocks) {
    result.push(v.infLine);
    result.push(v.uriLine);
  }

  return result.join('\n');
}

function rewriteHlsPlaylist(
  rawM3u8: string,
  baseUrl: string,
  streamId: string
): { playlistText: string; segmentUrls: string[]; totalDurationSec: number } {
  const sortedM3u8 = rawM3u8.includes('#EXT-X-STREAM-INF')
    ? sortMasterM3u8VariantsByQuality(rawM3u8)
    : rawM3u8;
  const segmentUrls: string[] = [];
  const base = new URL(baseUrl);
  const lines = sortedM3u8.split(/\r?\n/);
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
    embedUrl: `https://${host}/sharing/embed?surl=${encodeURIComponent(surl)}&autoplay=true${metaQuery}${pwdQuery}`,
    altEmbedUrl: `https://${altHost}/sharing/embed?surl=${encodeURIComponent(surl)}&autoplay=true${metaQuery}${pwdQuery}`,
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
      streamQuality?: string;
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
      streamQuality?: string;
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

export function extractGoogleDriveFileId(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  const fileDMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (fileDMatch && fileDMatch[1]) return fileDMatch[1];
  const dMatch = trimmed.match(/\/d\/([a-zA-Z0-9_-]+)/i);
  if (dMatch && dMatch[1]) return dMatch[1];
  const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/i);
  if (idMatch && idMatch[1]) return idMatch[1];
  return null;
}

export function isGoogleDriveUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /(?:drive|docs)\.google\.com/i.test(rawUrl);
}

export function extractGoogleDriveResourceKey(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    return (u.searchParams.get('resourcekey') || '').trim();
  } catch {
    const m = rawUrl.match(/[?&]resourcekey=([a-zA-Z0-9_-]+)/i);
    return m?.[1] || '';
  }
}

export interface GoogleDriveQualityOption {
  itag: string;
  label: string;
  streamUrl: string;
}

export interface ResolvedGoogleDrivePayload {
  ok: boolean;
  mode: 'hls' | 'stream' | 'embed';
  hlsUrl?: string;
  streamUrl: string;
  transcodedUrl?: string;
  defaultQualityLabel?: string;
  qualities?: GoogleDriveQualityOption[];
  embedUrl: string;
  altEmbedUrl: string;
  webPlayerUrl: string;
  shareUrl: string;
  fileId: string;
  title: string;
  _internal?: { cacheId: string };
}

interface GoogleDriveUpstreamEntry {
  itag: string;
  label: string;
  upstreamUrl: string;
  cookieHeader: string;
  contentType: string;
  isRaw: boolean;
}

interface GoogleDriveUpstreamResolution {
  defaultTarget?: GoogleDriveUpstreamEntry;
  transcodedTarget?: GoogleDriveUpstreamEntry;
  targets: GoogleDriveUpstreamEntry[];
  hlsManifestUrl?: string;
  cookieHeader: string;
  title?: string;
  exp: number;
}

const GDRIVE_RESOLVE_CACHE = new Map<string, { payload: ResolvedGoogleDrivePayload; exp: number }>();
const GDRIVE_UPSTREAM_CACHE = new Map<string, GoogleDriveUpstreamResolution>();
const DEFAULT_GDRIVE_WORKSPACE_API_KEY = 'AIzaSyDVQw45DwoYh632gvsP5vPDqEKvb-Ywnb8';

function isGoogleDriveVideoContentType(ct: string): boolean {
  const lower = (ct || '').toLowerCase();
  if (!lower) return true;
  if (lower.includes('text/html') || lower.includes('application/xhtml')) return false;
  if (lower.includes('video/') || lower.includes('application/octet-stream') || lower.includes('binary/octet-stream')) {
    return true;
  }
  return !lower.startsWith('text/');
}

function isNonNativeBrowserVideoFormat(ct: string, contentDisposition = ''): boolean {
  const lowerCt = (ct || '').toLowerCase();
  const lowerDisp = (contentDisposition || '').toLowerCase();
  if (
    lowerCt.includes('matroska') ||
    lowerCt.includes('x-msvideo') ||
    lowerCt.includes('avi') ||
    lowerCt.includes('x-flv') ||
    lowerCt.includes('x-ms-wmv')
  ) {
    return true;
  }
  if (/\.(?:mkv|avi|flv|wmv|ts|vob)(?:["'\s;]|$)/i.test(lowerDisp)) {
    return true;
  }
  return false;
}

function isAllowedGoogleStreamHost(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return (
      u.protocol === 'https:' &&
      (h.endsWith('.google.com') ||
        h.endsWith('.googleusercontent.com') ||
        h.endsWith('.googlevideo.com') ||
        h.endsWith('.googleapis.com') ||
        h === 'drive.google.com' ||
        h === 'docs.google.com')
    );
  } catch {
    return false;
  }
}

function parseHtmlTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag)) !== null) {
    const key = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? m[4] ?? '').replace(/&amp;/g, '&');
    attrs[key] = val;
  }
  return attrs;
}

function extractGoogleDriveConfirmedDownloadUrl(html: string, baseUrl: string, fileId: string): string | null {
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm: RegExpExecArray | null;
  while ((fm = formRe.exec(html)) !== null) {
    const formAttrs = parseHtmlTagAttributes(fm[1] || '');
    const action = formAttrs.action || '';
    const formId = (formAttrs.id || '').toLowerCase();
    if (formId === 'download-form' || /download|\/uc\b/i.test(action)) {
      try {
        const target = new URL(action || 'https://drive.usercontent.google.com/download', baseUrl);
        const formBody = fm[2] || '';
        const inputRe = /<input\b[^>]*>/gi;
        let im: RegExpExecArray | null;
        while ((im = inputRe.exec(formBody)) !== null) {
          const inpAttrs = parseHtmlTagAttributes(im[0]);
          if (inpAttrs.name && inpAttrs.value !== undefined) {
            target.searchParams.set(inpAttrs.name, inpAttrs.value);
          }
        }
        if (!target.searchParams.has('id')) target.searchParams.set('id', fileId);
        if (!target.searchParams.has('export')) target.searchParams.set('export', 'download');
        if (!target.searchParams.has('confirm')) target.searchParams.set('confirm', 't');
        if (isAllowedGoogleStreamHost(target.toString())) {
          return target.toString();
        }
      } catch {
        // continue checking other forms
      }
    }
  }

  const linkRe = /<a\b([^>]*)>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(html)) !== null) {
    const aAttrs = parseHtmlTagAttributes(lm[1] || '');
    if (aAttrs.href && /(?:confirm|uuid)=/i.test(aAttrs.href)) {
      try {
        const target = new URL(aAttrs.href, baseUrl);
        if (isAllowedGoogleStreamHost(target.toString())) {
          return target.toString();
        }
      } catch {
        // ignore invalid href
      }
    }
  }

  const confirmMatch =
    html.match(/[?&]confirm=([0-9A-Za-z_-]+)/i) ||
    html.match(/name=["']?confirm["']?[^>]*value=["']?([0-9A-Za-z_-]+)["']?/i);
  const uuidMatch =
    html.match(/[?&]uuid=([0-9A-Za-z_-]+)/i) ||
    html.match(/name=["']?uuid["']?[^>]*value=["']?([0-9A-Za-z_-]+)["']?/i);

  if (uuidMatch?.[1] || confirmMatch?.[1]) {
    const target = new URL('https://drive.usercontent.google.com/download');
    target.searchParams.set('id', fileId);
    target.searchParams.set('export', 'download');
    target.searchParams.set('confirm', confirmMatch?.[1] || 't');
    if (uuidMatch?.[1]) target.searchParams.set('uuid', uuidMatch[1]);
    return target.toString();
  }

  return null;
}

function decodeGoogleEscapedString(raw: string): string {
  return raw
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u002f/gi, '/')
    .replace(/\\x26/gi, '&')
    .replace(/\\x3d/gi, '=')
    .replace(/\\x2f/gi, '/')
    .replace(/\\\//g, '/');
}

function getGoogleDriveItagLabel(itag: number): string {
  if (itag === 37) return '1080p HD';
  if (itag === 22) return '720p HD';
  if (itag === 59) return '480p';
  if (itag === 18) return '360p';
  return itag > 0 ? `Stream ${itag}` : 'HD';
}

function extractGoogleDrivePreviewStreamCandidates(html: string): Array<{ itag: number; label: string; url: string }> {
  const candidates: Array<{ itag: number; label: string; url: string }> = [];
  const pushStream = (itagNum: number, rawUrl: string) => {
    const decoded = decodeGoogleEscapedString(rawUrl).trim();
    if (isAllowedGoogleStreamHost(decoded) && decoded.includes('videoplayback')) {
      candidates.push({
        itag: itagNum,
        label: getGoogleDriveItagLabel(itagNum),
        url: decoded,
      });
    }
  };

  const fmtMapMatch =
    html.match(/"fmt_stream_map"\s*,\s*"([^"]+)"/) ||
    html.match(/"fmt_stream_map"\s*:\s*"([^"]+)"/) ||
    html.match(/"url_encoded_fmt_stream_map"\s*,\s*"([^"]+)"/) ||
    html.match(/"url_encoded_fmt_stream_map"\s*:\s*"([^"]+)"/);

  if (fmtMapMatch?.[1]) {
    const entries = fmtMapMatch[1].split(',');
    for (const entry of entries) {
      if (entry.includes('|')) {
        const pipeIdx = entry.indexOf('|');
        const itag = Number.parseInt(entry.slice(0, pipeIdx), 10) || 0;
        const urlPart = entry.slice(pipeIdx + 1);
        pushStream(itag, urlPart);
      } else {
        const sp = new URLSearchParams(decodeGoogleEscapedString(entry));
        const urlPart = sp.get('url');
        const itag = Number.parseInt(sp.get('itag') || '0', 10) || 0;
        if (urlPart) pushStream(itag, urlPart);
      }
    }
  }

  if (candidates.length === 0) {
    const rawPlaybackMatches =
      html.match(
        /https?:(?:\\\/\\\/|\/\/)[^"'\s<>]*?(?:googlevideo\.com|drive\.google\.com)(?:\\\/|\/)videoplayback[^"'\s<>]*/gi
      ) || [];
    for (const m of rawPlaybackMatches) {
      const itagMatch = m.match(/itag(?:=|\\u003d|\\x3d)(\d+)/i);
      const itag = itagMatch ? Number.parseInt(itagMatch[1], 10) : 0;
      pushStream(itag, m);
    }
  }

  const qualityRank: Record<number, number> = { 37: 4, 22: 3, 59: 2, 18: 1 };
  candidates.sort((a, b) => (qualityRank[b.itag] || 0) - (qualityRank[a.itag] || 0));

  const seen = new Set<string>();
  const ordered: Array<{ itag: number; label: string; url: string }> = [];
  for (const c of candidates) {
    if (!seen.has(c.url)) {
      seen.add(c.url);
      ordered.push(c);
    }
  }
  return ordered;
}

function extractGetVideoInfoStreamCandidates(body: string): Array<{ itag: number; label: string; url: string }> {
  const params = new URLSearchParams(body);
  if (params.get('status') === 'fail') return [];
  const candidates: Array<{ itag: number; label: string; url: string }> = [];

  const fmtMap = params.get('fmt_stream_map') || '';
  if (fmtMap) {
    for (const entry of fmtMap.split(',')) {
      const pipeIdx = entry.indexOf('|');
      if (pipeIdx <= 0) continue;
      const itag = Number.parseInt(entry.slice(0, pipeIdx), 10) || 0;
      const urlPart = entry.slice(pipeIdx + 1).trim();
      if (isAllowedGoogleStreamHost(urlPart)) {
        candidates.push({ itag, label: getGoogleDriveItagLabel(itag), url: urlPart });
      }
    }
  }

  const urlEncodedMap = params.get('url_encoded_fmt_stream_map') || '';
  if (urlEncodedMap && candidates.length === 0) {
    for (const entry of urlEncodedMap.split(',')) {
      const sp = new URLSearchParams(entry);
      const urlPart = sp.get('url') || '';
      const itag = Number.parseInt(sp.get('itag') || '0', 10) || 0;
      if (urlPart && isAllowedGoogleStreamHost(urlPart)) {
        candidates.push({ itag, label: getGoogleDriveItagLabel(itag), url: urlPart });
      }
    }
  }

  const qualityRank: Record<number, number> = { 37: 4, 22: 3, 59: 2, 18: 1 };
  candidates.sort((a, b) => (qualityRank[b.itag] || 0) - (qualityRank[a.itag] || 0));
  return candidates;
}

async function readTextLimited(res: globalThis.Response, maxBytes = 256 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseWorkspaceVideoPlaybackJson(
  rawJson: string
): {
  hlsManifestUrl: string;
  formatCandidates: Array<{ itag: number; label: string; url: string }>;
  title: string;
} {
  const parsed = JSON.parse(rawJson) as {
    mediaMetadata?: { title?: string };
    mediaStreamingData?: {
      hlsManifestUrl?: string;
      serializedHouseBrandPlayerResponse?: string;
    };
  };

  const title = typeof parsed?.mediaMetadata?.title === 'string' ? parsed.mediaMetadata.title.trim() : '';
  const streaming = parsed?.mediaStreamingData;
  const rawHls = typeof streaming?.hlsManifestUrl === 'string' ? streaming.hlsManifestUrl.trim() : '';
  const hlsManifestUrl = rawHls && isAllowedGoogleStreamHost(rawHls) ? rawHls : '';

  const formatCandidates: Array<{ itag: number; label: string; url: string }> = [];
  if (typeof streaming?.serializedHouseBrandPlayerResponse === 'string' && streaming.serializedHouseBrandPlayerResponse) {
    try {
      const playerObj = JSON.parse(streaming.serializedHouseBrandPlayerResponse) as {
        streamingData?: {
          formats?: Array<{ itag?: number; url?: string; mimeType?: string; qualityLabel?: string }>;
        };
      };
      const formats = Array.isArray(playerObj?.streamingData?.formats) ? playerObj.streamingData.formats : [];
      for (const fmt of formats) {
        const url = typeof fmt?.url === 'string' ? fmt.url.trim() : '';
        if (!url || !isAllowedGoogleStreamHost(url)) continue;
        const mime = (fmt?.mimeType || '').toLowerCase();
        if (mime && !mime.includes('video/mp4') && !mime.includes('video/webm')) continue;
        const itag = Number(fmt?.itag) || 0;
        const label =
          (typeof fmt?.qualityLabel === 'string' && fmt.qualityLabel.trim()) ||
          getGoogleDriveItagLabel(itag);
        formatCandidates.push({ itag, label, url });
      }
    } catch {
      // ignore malformed nested player payload
    }
  }

  const qualityRank: Record<number, number> = { 37: 4, 22: 3, 59: 2, 18: 1 };
  formatCandidates.sort((a, b) => (qualityRank[b.itag] || 0) - (qualityRank[a.itag] || 0));

  return { hlsManifestUrl, formatCandidates, title };
}

async function fetchWorkspaceVideoPlayback(
  fileId: string,
  resourceKey = '',
  initialCookies = ''
): Promise<{
  hlsManifestUrl: string;
  formatCandidates: Array<{ itag: number; label: string; url: string }>;
  title: string;
  cookieHeader: string;
} | null> {
  let cookieJar = initialCookies;

  const invokeApi = async (apiKey: string) => {
    const url =
      `https://workspacevideo-pa.googleapis.com/v1/drive/media/${encodeURIComponent(fileId)}/playback` +
      `?key=${encodeURIComponent(apiKey)}` +
      (resourceKey ? `&resourceKey=${encodeURIComponent(resourceKey)}` : '');
    const res = await safeFetch(url, {
      method: 'GET',
      requireTeraBoxHost: false,
      forwardCookies: true,
      timeoutMs: 8500,
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://drive.google.com/',
        Origin: 'https://drive.google.com',
        ...(cookieJar ? { Cookie: cookieJar } : {}),
        ...(resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${fileId}/${resourceKey}` } : {}),
      },
    });
    cookieJar = mergeCookieStrings(cookieJar, res.setCookies);
    return res.response;
  };

  try {
    let apiRes = await invokeApi(DEFAULT_GDRIVE_WORKSPACE_API_KEY);
    if (apiRes.status === 400 || apiRes.status === 401 || apiRes.status === 403) {
      await apiRes.body?.cancel().catch(() => {});
      const previewUrl =
        `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview` +
        (resourceKey ? `?resourcekey=${encodeURIComponent(resourceKey)}` : '');
      const previewRes = await safeFetch(previewUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        forwardCookies: true,
        timeoutMs: 8000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: 'https://drive.google.com/',
          ...(cookieJar ? { Cookie: cookieJar } : {}),
        },
      });
      cookieJar = mergeCookieStrings(cookieJar, previewRes.setCookies);
      const previewCt = (previewRes.response.headers.get('content-type') || '').toLowerCase();
      if (previewRes.response.status === 200 && previewCt.includes('text/html')) {
        const html = await readTextLimited(previewRes.response, 512 * 1024);
        const keyMatch = html.match(
          /["']([A-Za-z0-9_-]{30,50})["']\s*,\s*["']https:\/\/workspacevideo-pa\.googleapis\.com["']/i
        );
        if (keyMatch?.[1] && keyMatch[1] !== DEFAULT_GDRIVE_WORKSPACE_API_KEY) {
          apiRes = await invokeApi(keyMatch[1]);
        } else {
          return null;
        }
      } else {
        await previewRes.response.body?.cancel().catch(() => {});
        return null;
      }
    }

    if (apiRes.status !== 200) {
      await apiRes.body?.cancel().catch(() => {});
      return null;
    }

    const rawText = await readTextLimited(apiRes, 512 * 1024);
    const parsed = parseWorkspaceVideoPlaybackJson(rawText);
    if (!parsed.hlsManifestUrl && parsed.formatCandidates.length === 0) {
      return null;
    }
    return {
      ...parsed,
      cookieHeader: cookieJar,
    };
  } catch {
    return null;
  }
}

async function resolveGoogleDriveAllUpstreams(
  fileId: string,
  forceFresh = false,
  resourceKey = ''
): Promise<GoogleDriveUpstreamResolution | null> {
  const cacheKey = resourceKey ? `${fileId}::${resourceKey}` : fileId;
  if (!forceFresh) {
    const cached = GDRIVE_UPSTREAM_CACHE.get(cacheKey);
    if (cached && Date.now() < cached.exp) {
      return cached;
    }
  }

  let cookieJar = '';

  const probeMediaUrl = async (
    targetUrl: string,
    extraCookie = '',
    allowFormFollow = true
  ): Promise<{ upstreamUrl: string; cookieHeader: string; contentType: string; nonNative: boolean } | null> => {
    const activeCookies = mergeCookieStrings(cookieJar, extraCookie);
    const runProbe = async (useRange: boolean) =>
      safeFetch(targetUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        forwardCookies: true,
        timeoutMs: 9000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: 'https://drive.google.com/',
          ...(useRange ? { Range: 'bytes=0-1024' } : {}),
          ...(activeCookies ? { Cookie: activeCookies } : {}),
        },
      });

    let probed = await runProbe(true);
    if (probed.response.status === 416 || probed.response.status === 400 || probed.response.status === 403) {
      await probed.response.body?.cancel().catch(() => {});
      probed = await runProbe(false);
    }

    cookieJar = mergeCookieStrings(activeCookies, probed.setCookies);
    const ct = (probed.response.headers.get('content-type') || '').toLowerCase();
    const disp = probed.response.headers.get('content-disposition') || '';
    const st = probed.response.status;

    if ((st === 200 || st === 206) && isGoogleDriveVideoContentType(ct)) {
      await probed.response.body?.cancel().catch(() => {});
      return {
        upstreamUrl: probed.finalUrl,
        cookieHeader: cookieJar,
        contentType: ct || 'video/mp4',
        nonNative: isNonNativeBrowserVideoFormat(ct, disp),
      };
    }

    if (allowFormFollow && ct.includes('text/html')) {
      const html = await readTextLimited(probed.response);
      const confirmedUrl = extractGoogleDriveConfirmedDownloadUrl(html, probed.finalUrl, fileId);
      if (confirmedUrl && confirmedUrl !== targetUrl) {
        let confirmed = await safeFetch(confirmedUrl, {
          method: 'GET',
          requireTeraBoxHost: false,
          forwardCookies: true,
          timeoutMs: 9000,
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: 'https://drive.google.com/',
            Range: 'bytes=0-1024',
            ...(cookieJar ? { Cookie: cookieJar } : {}),
          },
        });
        if (confirmed.response.status === 416 || confirmed.response.status === 400 || confirmed.response.status === 403) {
          await confirmed.response.body?.cancel().catch(() => {});
          confirmed = await safeFetch(confirmedUrl, {
            method: 'GET',
            requireTeraBoxHost: false,
            forwardCookies: true,
            timeoutMs: 9000,
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: 'https://drive.google.com/',
              ...(cookieJar ? { Cookie: cookieJar } : {}),
            },
          });
        }
        const nextCookies = mergeCookieStrings(cookieJar, confirmed.setCookies);
        const confirmedCt = (confirmed.response.headers.get('content-type') || '').toLowerCase();
        const confirmedDisp = confirmed.response.headers.get('content-disposition') || '';
        const confirmedSt = confirmed.response.status;
        await confirmed.response.body?.cancel().catch(() => {});
        if ((confirmedSt === 200 || confirmedSt === 206) && isGoogleDriveVideoContentType(confirmedCt)) {
          return {
            upstreamUrl: confirmed.finalUrl,
            cookieHeader: nextCookies,
            contentType: confirmedCt || 'video/mp4',
            nonNative: isNonNativeBrowserVideoFormat(confirmedCt, confirmedDisp),
          };
        }
      }
      return null;
    }

    await probed.response.body?.cancel().catch(() => {});
    return null;
  };

  const rkParam = resourceKey ? `&resourcekey=${encodeURIComponent(resourceKey)}` : '';
  const rawProbeUrls = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t${rkParam}`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}${rkParam}`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t${rkParam}`,
    `https://docs.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t${rkParam}`,
  ];

  // Query Workspace Video Playback API (gives adaptive HLS + transcoded H.264/AAC MP4s)
  // concurrently with the primary raw download probe so both resolve in ~250ms.
  const [workspaceSettled, primaryRawSettled] = await Promise.allSettled([
    fetchWorkspaceVideoPlayback(fileId, resourceKey, cookieJar),
    probeMediaUrl(rawProbeUrls[0], '', true),
  ]);

  const workspaceInfo = workspaceSettled.status === 'fulfilled' ? workspaceSettled.value : null;
  let hlsManifestUrl = workspaceInfo?.hlsManifestUrl || '';
  const discoveredTitle = workspaceInfo?.title || '';
  if (workspaceInfo?.cookieHeader) {
    cookieJar = mergeCookieStrings(cookieJar, workspaceInfo.cookieHeader);
  }

  let rawTarget: GoogleDriveUpstreamEntry | null = null;
  let rawIsNonNative = false;
  if (primaryRawSettled.status === 'fulfilled' && primaryRawSettled.value) {
    const hit = primaryRawSettled.value;
    rawIsNonNative = hit.nonNative;
    rawTarget = {
      itag: 'raw',
      label: 'Original',
      upstreamUrl: hit.upstreamUrl,
      cookieHeader: hit.cookieHeader,
      contentType: hit.contentType,
      isRaw: true,
    };
  }

  const transcodedEntries: GoogleDriveUpstreamEntry[] = [];
  const collectTranscodedStreams = async (
    candidates: Array<{ itag: number; label: string; url: string }>,
    extraCookies: string
  ) => {
    const uniqueCandidates = candidates
      .filter((c, idx, arr) => {
        const key = String(c.itag || idx + 1);
        return arr.findIndex((x, i) => String(x.itag || i + 1) === key) === idx;
      })
      .slice(0, 4);

    const probedList = await Promise.allSettled(
      uniqueCandidates.map(async (c) => {
        const hit = await probeMediaUrl(c.url, extraCookies, false);
        return hit ? { candidate: c, hit } : null;
      })
    );

    for (const item of probedList) {
      if (item.status !== 'fulfilled' || !item.value) continue;
      const { candidate, hit } = item.value;
      const itagKey = String(candidate.itag || transcodedEntries.length + 1);
      if (transcodedEntries.some((t) => t.itag === itagKey)) continue;
      transcodedEntries.push({
        itag: itagKey,
        label: candidate.label,
        upstreamUrl: hit.upstreamUrl,
        cookieHeader: hit.cookieHeader,
        contentType: hit.contentType,
        isRaw: false,
      });
    }
  };

  if (workspaceInfo && workspaceInfo.formatCandidates.length > 0) {
    await collectTranscodedStreams(workspaceInfo.formatCandidates, cookieJar);
  }

  // Only probe slower legacy fallback URLs if Workspace API didn't yield HLS or transcoded MP4s
  if (!hlsManifestUrl && transcodedEntries.length === 0) {
    if (!rawTarget) {
      for (const url of rawProbeUrls.slice(1)) {
        try {
          const hit = await probeMediaUrl(url, '', true);
          if (hit) {
            rawIsNonNative = hit.nonNative;
            rawTarget = {
              itag: 'raw',
              label: 'Original',
              upstreamUrl: hit.upstreamUrl,
              cookieHeader: hit.cookieHeader,
              contentType: hit.contentType,
              isRaw: true,
            };
            break;
          }
        } catch {
          // try next raw URL
        }
      }
    }

    const infoUrls = [
      `https://drive.google.com/get_video_info?docid=${encodeURIComponent(fileId)}`,
      `https://drive.google.com/u/0/get_video_info?docid=${encodeURIComponent(fileId)}`,
      `https://docs.google.com/get_video_info?docid=${encodeURIComponent(fileId)}`,
    ];

    for (const infoUrl of infoUrls) {
      if (transcodedEntries.length > 0) break;
      try {
        const infoRes = await safeFetch(infoUrl, {
          method: 'GET',
          requireTeraBoxHost: false,
          forwardCookies: true,
          timeoutMs: 6500,
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: 'https://drive.google.com/',
          },
        });
        const infoCookies = mergeCookieStrings(cookieJar, infoRes.setCookies);
        if (infoRes.response.status === 200) {
          const body = await readTextLimited(infoRes.response, 256 * 1024);
          const candidates = extractGetVideoInfoStreamCandidates(body);
          if (candidates.length > 0) {
            await collectTranscodedStreams(candidates, infoCookies);
          }
        } else {
          await infoRes.response.body?.cancel().catch(() => {});
        }
      } catch {
        // try next info endpoint
      }
    }

    if (transcodedEntries.length === 0) {
      const pageUrls = [
        `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview${rkParam ? `?resourcekey=${encodeURIComponent(resourceKey)}` : ''}`,
        `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view${rkParam ? `?resourcekey=${encodeURIComponent(resourceKey)}` : ''}`,
      ];
      for (const pageUrl of pageUrls) {
        if (transcodedEntries.length > 0) break;
        try {
          const pageRes = await safeFetch(pageUrl, {
            method: 'GET',
            requireTeraBoxHost: false,
            forwardCookies: true,
            timeoutMs: 8000,
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: 'https://drive.google.com/',
            },
          });
          const pageCookies = mergeCookieStrings(cookieJar, pageRes.setCookies);
          const pageCt = (pageRes.response.headers.get('content-type') || '').toLowerCase();
          if (pageRes.response.status === 200 && pageCt.includes('text/html')) {
            const html = await readTextLimited(pageRes.response, 512 * 1024);
            const candidates = extractGoogleDrivePreviewStreamCandidates(html);
            if (candidates.length > 0) {
              await collectTranscodedStreams(candidates, pageCookies);
            }
          } else {
            await pageRes.response.body?.cancel().catch(() => {});
          }
        } catch {
          // try next page URL
        }
      }
    }
  }

  const bestTranscoded = transcodedEntries[0];
  const defaultTarget =
    rawIsNonNative && bestTranscoded
      ? bestTranscoded
      : rawTarget && !rawIsNonNative && (!bestTranscoded || bestTranscoded.itag !== '37')
        ? bestTranscoded || rawTarget
        : bestTranscoded || rawTarget;

  if (!hlsManifestUrl && !defaultTarget) return null;

  const targets: GoogleDriveUpstreamEntry[] = [];
  for (const t of transcodedEntries) {
    targets.push(t);
  }
  if (rawTarget && !rawIsNonNative) {
    targets.unshift(rawTarget);
  } else if (rawTarget) {
    targets.push(rawTarget);
  }

  const resolution: GoogleDriveUpstreamResolution = {
    defaultTarget,
    transcodedTarget: bestTranscoded,
    targets,
    ...(hlsManifestUrl ? { hlsManifestUrl } : {}),
    cookieHeader: cookieJar,
    ...(discoveredTitle ? { title: discoveredTitle } : {}),
    exp: Date.now() + 10 * 60 * 1000,
  };

  GDRIVE_UPSTREAM_CACHE.set(cacheKey, resolution);
  return resolution;
}

export async function resolveGoogleDriveStream(
  rawUrl: string,
  bypassCache = false
): Promise<ResolvedGoogleDrivePayload> {
  const fileId = extractGoogleDriveFileId(rawUrl);
  if (!fileId) {
    throw new Error('Invalid Google Drive URL. File ID not found.');
  }
  const resourceKey = extractGoogleDriveResourceKey(rawUrl);
  const cacheKey = resourceKey ? `${fileId}::${resourceKey}` : fileId;

  const cached = GDRIVE_RESOLVE_CACHE.get(cacheKey);
  if (!bypassCache && cached && Date.now() < cached.exp) {
    const cachedStreamId = cached.payload._internal?.cacheId;
    if (cached.payload.mode !== 'hls' || (cachedStreamId && HLS_CACHE.has(cachedStreamId))) {
      return cached.payload;
    }
  }

  const rkQuery = resourceKey ? `?resourcekey=${encodeURIComponent(resourceKey)}` : '';
  const embedUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview${rkQuery}`;
  const altEmbedUrl = `https://docs.google.com/file/d/${encodeURIComponent(fileId)}/preview${rkQuery}`;
  const webPlayerUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view${rkQuery}`;
  const shareUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view${rkQuery}`;
  const rkStreamParam = resourceKey ? `rk=${encodeURIComponent(resourceKey)}` : '';
  const baseStreamUrl = `/api/gdrive/stream/${encodeURIComponent(fileId)}${rkStreamParam ? `?${rkStreamParam}` : ''}`;
  const appendStreamParam = (key: string, val: string) =>
    `${baseStreamUrl}${baseStreamUrl.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(val)}`;

  let mode: 'hls' | 'stream' | 'embed' = 'embed';
  let hlsUrl: string | undefined;
  let internalCacheId: string | undefined;
  let qualities: GoogleDriveQualityOption[] | undefined;
  let transcodedUrl: string | undefined;
  let defaultQualityLabel: string | undefined;
  let title = 'Google Drive Video';

  try {
    const resolution = await resolveGoogleDriveAllUpstreams(fileId, bypassCache, resourceKey);
    if (resolution) {
      if (resolution.title) {
        title = resolution.title;
      }
      if (resolution.transcodedTarget) {
        transcodedUrl = appendStreamParam('itag', 'transcoded');
      } else if (resolution.defaultTarget && !resolution.defaultTarget.isRaw) {
        transcodedUrl = baseStreamUrl;
      }
      if (resolution.defaultTarget) {
        defaultQualityLabel = resolution.defaultTarget.label;
      }
      if (resolution.targets.length > 0) {
        qualities = resolution.targets.map((t) => ({
          itag: t.itag,
          label: t.label,
          streamUrl: appendStreamParam('itag', t.itag),
        }));
      }

      if (resolution.hlsManifestUrl) {
        try {
          const manifestRes = await safeFetch(resolution.hlsManifestUrl, {
            method: 'GET',
            requireTeraBoxHost: false,
            forwardCookies: true,
            timeoutMs: 9000,
            headers: {
              'User-Agent': BROWSER_UA,
              Referer: 'https://drive.google.com/',
              Origin: 'https://drive.google.com',
              ...(resolution.cookieHeader ? { Cookie: resolution.cookieHeader } : {}),
            },
          });
          const mergedCookie = mergeCookieStrings(resolution.cookieHeader, manifestRes.setCookies);
          if (manifestRes.response.status === 200) {
            const rawM3u8 = await manifestRes.response.text();
            if (rawM3u8.trim().startsWith('#EXTM3U')) {
              const prioritizedM3u8 = prioritizeHindiAudioInMasterM3u8(rawM3u8);
              const streamId = crypto.randomUUID();
              const rewritten = rewriteHlsPlaylist(
                prioritizedM3u8,
                manifestRes.finalUrl || resolution.hlsManifestUrl,
                streamId
              );
              if (rewritten.segmentUrls.length > 0) {
                pruneCaches();
                HLS_CACHE.set(streamId, {
                  sourceUrl: shareUrl,
                  fid: fileId,
                  playlistText: rewritten.playlistText,
                  segmentUrls: rewritten.segmentUrls,
                  cookieHeader: mergedCookie,
                  referer: 'https://drive.google.com/',
                  createdAt: Date.now(),
                });
                mode = 'hls';
                hlsUrl = `/api/terabox/hls/${streamId}`;
                internalCacheId = streamId;
              }
            }
          } else {
            await manifestRes.response.body?.cancel().catch(() => {});
          }
        } catch {
          // Fall back to direct MP4 stream below
        }
      }

      if (mode !== 'hls' && resolution.defaultTarget) {
        mode = 'stream';
      }
    }
  } catch {
    mode = 'embed';
  }

  const payload: ResolvedGoogleDrivePayload = {
    ok: true,
    mode,
    ...(hlsUrl ? { hlsUrl } : {}),
    streamUrl: baseStreamUrl,
    ...(transcodedUrl ? { transcodedUrl } : {}),
    ...(defaultQualityLabel ? { defaultQualityLabel } : {}),
    ...(qualities ? { qualities } : {}),
    embedUrl,
    altEmbedUrl,
    webPlayerUrl,
    shareUrl,
    fileId,
    title,
    ...(internalCacheId ? { _internal: { cacheId: internalCacheId } } : {}),
  };

  if (mode === 'hls' || mode === 'stream') {
    GDRIVE_RESOLVE_CACHE.set(cacheKey, { payload, exp: Date.now() + 10 * 60 * 1000 });
  } else {
    GDRIVE_RESOLVE_CACHE.delete(cacheKey);
  }
  return payload;
}

function isHindiM3u8MediaLine(line: string): boolean {
  const langMatch = line.match(/LANGUAGE="([^"]+)"/i);
  const nameMatch = line.match(/NAME="([^"]+)"/i);
  const lang = (langMatch?.[1] || '').trim().toLowerCase();
  const name = (nameMatch?.[1] || '').trim();
  if (/^(?:hi|hin|hi[-_]in|hindi)$/i.test(lang)) return true;
  if (/\b(?:hindi|hin|हिन्दी)\b/i.test(name)) return true;
  return false;
}

function setM3u8Attribute(line: string, key: string, value: string): string {
  const re = new RegExp(`(${key}=)([^,\\r\\n]+)`, 'i');
  if (re.test(line)) {
    return line.replace(re, `$1${value}`);
  }
  return `${line},${key}=${value}`;
}

function prioritizeHindiAudioInMasterM3u8(rawM3u8: string): string {
  const lines = rawM3u8.split(/\r?\n/);
  const audioLineIndices: number[] = [];
  let firstHindiIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=AUDIO/i.test(line)) {
      audioLineIndices.push(i);
      if (firstHindiIdx === -1 && isHindiM3u8MediaLine(line)) {
        firstHindiIdx = i;
      }
    }
  }

  if (firstHindiIdx === -1 || audioLineIndices.length <= 1) {
    return rawM3u8;
  }

  for (const idx of audioLineIndices) {
    let nextLine = lines[idx];
    if (idx === firstHindiIdx) {
      nextLine = setM3u8Attribute(nextLine, 'DEFAULT', 'YES');
      nextLine = setM3u8Attribute(nextLine, 'AUTOSELECT', 'YES');
    } else {
      nextLine = setM3u8Attribute(nextLine, 'DEFAULT', 'NO');
    }
    lines[idx] = nextLine;
  }

  return lines.join('\n');
}

function extractVariantPlaylistUrls(masterM3u8: string, baseUrl: string): string[] {
  const base = new URL(baseUrl);
  const lines = masterM3u8.split(/\r?\n/);
  const variants: Array<{ url: string; height: number; bandwidth: number }> = [];
  let pendingHeight = 0;
  let pendingBandwidth = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const resMatch = line.match(/RESOLUTION=\d+x(\d+)/i);
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      pendingHeight = resMatch?.[1] ? Number(resMatch[1]) || 0 : 0;
      pendingBandwidth = bwMatch?.[1] ? Number(bwMatch[1]) || 0 : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      variants.push({
        url: new URL(line, base).toString(),
        height: pendingHeight,
        bandwidth: pendingBandwidth,
      });
    } catch {
      // ignore invalid URI
    }
    pendingHeight = 0;
    pendingBandwidth = 0;
  }

  return variants
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
    .map((v) => v.url);
}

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
      const originHeaders: Record<string, string> = entry.referer.includes('drive.google.com')
        ? { Origin: 'https://drive.google.com' }
        : {};
      const upstream = await safeFetch(segUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        timeoutMs: 15000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: entry.referer,
          ...originHeaders,
          ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
        },
      });
      const upstreamRes = upstream.response;
      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel().catch(() => {});
        return null;
      }
      const rawCt = upstreamRes.headers.get('content-type') || '';
      const ct = (rawCt || 'video/mp2t').toLowerCase();
      const len = Number(upstreamRes.headers.get('content-length') || 0);
      if (ct.includes('mpegurl') || isHlsPlaylistUrl(segUrl) || len > MAX_SEG_PREFETCH_TOTAL_BYTES / 4) {
        await upstreamRes.body?.cancel().catch(() => {});
        return null;
      }
      const ab = await upstreamRes.arrayBuffer();
      const buf = Buffer.from(ab);
      const isGenericOctet = !rawCt || ct.includes('application/octet-stream') || ct.includes('binary/octet-stream');
      const resolvedCt = isGenericOctet && !isHlsPlaylistUrl(segUrl) ? 'video/mp2t' : rawCt || 'video/mp2t';
      if (buf.length > 0 && buf.length <= MAX_SINGLE_SEG_CACHE_BYTES) {
        const item: CachedSegmentEntry = {
          buffer: buf,
          contentType: resolvedCt,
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
      if (nextUrl && !isHlsPlaylistUrl(nextUrl)) {
        void prefetchSegmentIntoCache(streamId, entry, nextIdx);
      }
    }
  }
}

async function warmStreamFirstChunk(streamId: string, entry: CachedStreamEntry): Promise<void> {
  const existing = STREAM_FIRST_CHUNK_CACHE.get(streamId);
  if (existing && Date.now() - existing.createdAt <= SEG_PREFETCH_TTL_MS) return;
  try {
    const upstream = await safeFetch(entry.targetUrl, {
      method: 'GET',
      requireTeraBoxHost: false,
      timeoutMs: 10000,
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: entry.referer,
        Range: `bytes=0-${STREAM_FIRST_CHUNK_BYTES - 1}`,
        ...(entry.cookieHeader ? { Cookie: entry.cookieHeader } : {}),
      },
    });
    const res = upstream.response;
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const ct = res.headers.get('content-type') || entry.mimeType;
    if (ct.toLowerCase().includes('text/html')) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const cr = res.headers.get('content-range') || '';
    const totalMatch = cr.match(/\/(\d+)$/);
    const totalSize = totalMatch?.[1] ? Number(totalMatch[1]) : entry.size;
    if (res.status === 200 && Number(res.headers.get('content-length') || 0) > STREAM_FIRST_CHUNK_BYTES * 2) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > 0 && buf.length <= STREAM_FIRST_CHUNK_BYTES + 4096) {
      STREAM_FIRST_CHUNK_CACHE.set(streamId, {
        buffer: buf,
        contentType: ct && !ct.includes('application/octet-stream') ? ct : entry.mimeType,
        totalSize: Number.isFinite(totalSize) && totalSize > 0 ? totalSize : entry.size,
        createdAt: Date.now(),
      });
      pruneCaches();
    }
  } catch {
    // non-fatal warm miss
  }
}

function warmResolvedTeraBoxPayload(result: ResolvedTeraBoxPayload, awaitInitialWarm = false): Promise<void> {
  if (result.mode === 'embed') return Promise.resolve();
  const cacheId = result._internal?.cacheId;
  if (!cacheId) return Promise.resolve();
  if (result.mode === 'hls') {
    const entry = HLS_CACHE.get(cacheId);
    if (!entry) return Promise.resolve();
    const warmFirst = entry.segmentUrls[0] && !isHlsPlaylistUrl(entry.segmentUrls[0])
      ? prefetchSegmentIntoCache(cacheId, entry, 0)
      : Promise.resolve(null);
    const warmSecond = entry.segmentUrls[1] && !isHlsPlaylistUrl(entry.segmentUrls[1])
      ? prefetchSegmentIntoCache(cacheId, entry, 1)
      : Promise.resolve(null);
    return awaitInitialWarm ? Promise.allSettled([warmFirst, warmSecond]).then(() => {}) : Promise.resolve();
  }
  const entry = STREAM_CACHE.get(cacheId);
  if (!entry) return Promise.resolve();
  const task = warmStreamFirstChunk(cacheId, entry);
  return awaitInitialWarm ? task : Promise.resolve();
}

async function warmDirectStreamUrl(rawUrl: string): Promise<{ ok: boolean; mode: 'hls' | 'direct' }> {
  const validated = await assertPublicHttpUrl(rawUrl, false);
  const targetStr = validated.toString();
  const isHls = /\.m3u8($|\?)/i.test(validated.pathname) || /[?&](?:format|type)=m3u8\b/i.test(validated.search);
  if (isHls) {
    const m3u8Res = await safeFetch(targetStr, {
      method: 'GET',
      requireTeraBoxHost: false,
      timeoutMs: 6500,
      headers: { 'User-Agent': BROWSER_UA },
    });
    const text = await m3u8Res.response.text();
    let mediaText = text;
    let baseUrl = m3u8Res.finalUrl;
    if (text.includes('#EXT-X-STREAM-INF')) {
      const variants = extractVariantPlaylistUrls(text, baseUrl);
      if (variants[0]) {
        const subRes = await safeFetch(variants[0], {
          method: 'GET',
          requireTeraBoxHost: false,
          timeoutMs: 6500,
          headers: { 'User-Agent': BROWSER_UA },
        });
        mediaText = await subRes.response.text();
        baseUrl = subRes.finalUrl;
      }
    }
    const segUrls = mediaText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .slice(0, 2);
    await Promise.allSettled(
      segUrls.map(async (seg) => {
        try {
          const absSeg = new URL(seg, baseUrl).toString();
          const segRes = await safeFetch(absSeg, {
            method: 'GET',
            requireTeraBoxHost: false,
            timeoutMs: 6500,
            headers: { 'User-Agent': BROWSER_UA },
          });
          await segRes.response.arrayBuffer().catch(() => {});
        } catch {
          // ignore
        }
      })
    );
    return { ok: true, mode: 'hls' };
  }

  const probe = await safeFetch(targetStr, {
    method: 'GET',
    requireTeraBoxHost: false,
    timeoutMs: 6500,
    headers: {
      'User-Agent': BROWSER_UA,
      Range: 'bytes=0-262143',
    },
  });
  await probe.response.body?.cancel().catch(() => {});
  return { ok: probe.response.ok || probe.response.status === 206, mode: 'direct' };
}

async function resolveTeraBoxDirectStream(
  rawUrl: string,
  explicitFid = '',
  bypassCache = false,
  preferHls = false,
  preferOriginal = false
): Promise<ResolvedTeraBoxPayload> {
  const normalizedInput = rawUrl.trim();
  const cleanFid = explicitFid.replace(/[^0-9]/g, '');
  const modeSuffix = preferOriginal ? '::orig' : preferHls ? '::hls' : '';
  const cacheKey = `${normalizedInput}::${cleanFid}${modeSuffix}`;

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
        void warmResolvedTeraBoxPayload(p, false);
        return p;
      }
      RESOLVE_CACHE.delete(cacheKey);
    }

    const inflight = RESOLVE_INFLIGHT.get(cacheKey);
    if (inflight) {
      return inflight;
    }
  }

  const task = resolveTeraBoxDirectStreamUncached(normalizedInput, cleanFid, preferHls, preferOriginal).then((result) => {
    pruneCaches();
    const ttl = result.mode === 'embed' ? RESOLVE_EMBED_TTL_MS : RESOLVE_STREAM_TTL_MS;
    RESOLVE_CACHE.set(cacheKey, { payload: result, expiresAt: Date.now() + ttl });
    void warmResolvedTeraBoxPayload(result, false);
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
  explicitFid = '',
  preferHls = false,
  preferOriginal = false
): Promise<ResolvedTeraBoxPayload> {
  const validatedInput = await assertPublicHttpUrl(rawUrl, true);
  let keyInfo = extractTeraBoxKey(validatedInput);
  if (!keyInfo) {
    throw new Error('Could not find a valid TeraBox share key (/s/... or ?surl=...) in this link.');
  }

  const rawEnvNdus = (process.env.TERABOX_NDUS || '').trim();
  const envNdus = rawEnvNdus.replace(/^ndus=/i, '').replace(/[;\r\n].*$/, '').trim();
  const baseCookie = envNdus ? `ndus=${envNdus}` : '';

  interface TeraBoxHostSession {
    cookie: string;
    jsToken: string;
    pcfToken: string;
    dpLogId: string;
    pageUrl: string;
  }

  let cookieHeader = baseCookie;
  const hostSessions = new Map<string, TeraBoxHostSession>();
  const hostCookies = new Map<string, string>();
  const fallbackDpLogId = `${Date.now()}0001`;
  let pageFinalUrl = validatedInput.toString();

  const getCanonicalWebHost = (h: string) =>
    h.startsWith('dm.') ? `www.${h.slice(3)}` : h;

  const getOrCreateSession = (h: string): TeraBoxHostSession => {
    const webHost = getCanonicalWebHost(h.toLowerCase());
    let s = hostSessions.get(webHost);
    if (!s) {
      s = {
        cookie: hostCookies.get(webHost) || baseCookie,
        jsToken: '',
        pcfToken: '',
        dpLogId: fallbackDpLogId,
        pageUrl: `https://${webHost}/sharing/embed?surl=${encodeURIComponent(keyInfo!.embedSurl)}`,
      };
      hostSessions.set(webHost, s);
    }
    return s;
  };

  const deadlineAt = Date.now() + 20000;

  // Step 1 + Step 2 in parallel: gather per-host cookie jars & paired jsToken/pcftoken/dp-logid
  const initialTargets = [
    validatedInput.toString(),
    `https://www.1024terabox.com/sharing/embed?surl=${encodeURIComponent(keyInfo.embedSurl)}`,
    `https://www.terabox.com/sharing/embed?surl=${encodeURIComponent(keyInfo.embedSurl)}`,
    `https://www.1024tera.com/sharing/embed?surl=${encodeURIComponent(keyInfo.embedSurl)}`,
  ];

  const initResults = await Promise.allSettled(
    Array.from(new Set(initialTargets)).map(async (targetUrl, idx) => {
      const pf = await safeFetch(targetUrl, {
        method: 'GET',
        requireTeraBoxHost: true,
        timeoutMs: 4200,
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
      const webHost = getCanonicalWebHost(pfHost);
      const session = getOrCreateSession(webHost);
      const mergedJar = mergeCookieStrings(session.cookie, baseCookie, pf.setCookies);
      session.cookie = mergedJar;
      session.pageUrl = pf.finalUrl;
      hostCookies.set(webHost, mergedJar);
      hostCookies.set(pfHost, mergedJar);
      cookieHeader = mergeCookieStrings(cookieHeader, pf.setCookies);

      const extractedJsToken = extractJsTokenFromHtml(html);
      const extractedPcfToken = extractPcfTokenFromHtml(html);
      const extractedLogId = extractLogIdFromHtml(html);
      if (extractedJsToken) session.jsToken = extractedJsToken;
      if (extractedPcfToken) session.pcfToken = extractedPcfToken;
      if (extractedLogId) session.dpLogId = extractedLogId;

      if (isPrimary) {
        pageFinalUrl = pf.finalUrl;
        const redirectedKey = extractTeraBoxKey(new URL(pf.finalUrl));
        if (redirectedKey) keyInfo = redirectedKey;
      }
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
      Array.from(new Set([canonicalHost, 'www.1024terabox.com', 'www.terabox.com', 'www.1024tera.com'])).map(async (vHost) => {
        const session = getOrCreateSession(vHost);
        const verifyUrl = `https://${vHost}/share/verify?surl=${encodeURIComponent(embedSurl)}&app_id=250528&web=1&channel=dubox&clienttype=0&jsToken=${encodeURIComponent(session.jsToken)}&pcftoken=${encodeURIComponent(session.pcfToken)}`;
        const verifyRes = await safeFetch(verifyUrl, {
          method: 'POST',
          requireTeraBoxHost: true,
          timeoutMs: 3800,
          headers: {
            'User-Agent': BROWSER_UA,
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: session.pageUrl || pageFinalUrl,
            ...(session.cookie ? { Cookie: session.cookie } : {}),
          },
          body: new URLSearchParams({ pwd, vcode: '', vcode_str: '' }).toString(),
        });
        await verifyRes.response.text().catch(() => '');
        const updatedJar = mergeCookieStrings(session.cookie, verifyRes.setCookies);
        session.cookie = updatedJar;
        hostCookies.set(vHost, updatedJar);
        cookieHeader = mergeCookieStrings(cookieHeader, verifyRes.setCookies);
      })
    );
  }

  const hostsToTry = Array.from(
    new Set([canonicalHost, ...API_HOST_CANDIDATES])
  );
  const shortKeysToTry = Array.from(new Set([shortUrl, rawKey, embedSurl]));

  let discoveredEmbeds = defaultEmbeds;
  let discoveredTitle = 'TeraBox Video';
  let discoveredFiles: TeraBoxVideoFileItem[] = [];
  let discoveredActiveFid = targetFid;

  for (const host of hostsToTry) {
    if (Date.now() > deadlineAt) break;
    const webHost = getCanonicalWebHost(host);
    const session = getOrCreateSession(webHost);
    const hostCookie = session.cookie || cookieHeader;
    const hostJsToken = session.jsToken;
    const hostPcfToken = session.pcfToken;
    const hostDpLogId = session.dpLogId || fallbackDpLogId;
    const hostReferer = session.pageUrl || `https://${webHost}/sharing/embed?surl=${encodeURIComponent(embedSurl)}`;

    for (const activeShortKey of shortKeysToTry) {
      if (Date.now() > deadlineAt) break;
      try {
        const commonBase =
          `app_id=250528&web=1&channel=dubox&clienttype=0` +
          `&dp-logid=${encodeURIComponent(hostDpLogId)}` +
          `&jsToken=${encodeURIComponent(hostJsToken)}` +
          `&pcftoken=${encodeURIComponent(hostPcfToken)}`;

        const listShortKey = stripLeadingSharePrefix(activeShortKey);
        const listUrl = `https://${host}/share/list?${commonBase}&shorturl=${encodeURIComponent(listShortKey)}&root=1&page=1&num=100&order=name`;
        const infoUrl = `https://${host}/api/shorturlinfo?${commonBase}&shorturl=${encodeURIComponent(activeShortKey)}&root=1`;

        let shareId = '';
        let uk = '';
        let infoSign = '';
        let infoTimestamp = '';
        let infoRandsk = '';
        let foundItems: ShareFileCandidate[] = [];
        let gotChallenge = false;
        let shareNotFound = false;

        // Fetch share/list and shorturlinfo in parallel with paired host session
        const apiResponses = await Promise.allSettled(
          [listUrl, infoUrl].map(async (apiUrl) => {
            const apiRes = await safeFetch(apiUrl, {
              method: 'GET',
              requireTeraBoxHost: true,
              timeoutMs: 4000,
              headers: {
                'User-Agent': BROWSER_UA,
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: hostReferer,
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
          const errno = Number(data.errno);
          if (errno === 0) {
            shareId = String(data.shareid || data.share_id || shareId || '');
            uk = String(data.uk_str || data.uk || uk || '');
            infoSign = String(data.sign || infoSign || '');
            infoTimestamp = String(data.timestamp || infoTimestamp || '');
            if (typeof data.randsk === 'string' && data.randsk.trim()) {
              infoRandsk = data.randsk.trim();
            }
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
          } else if (errno === 400141 || errno === 460030) {
            gotChallenge = true;
          } else if (errno === 105 || errno === -9) {
            shareNotFound = true;
          }
        }

        if (gotChallenge && foundItems.length === 0) {
          // Move straight to the next candidate host (e.g. www.* instead of dm.*)
          break;
        }
        if (shareNotFound && foundItems.length === 0 && !shareId) {
          // Try remaining keys on this host, then continue checking other mirror hosts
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
                  `https://${host}/share/list?${commonBase}` +
                  `&shorturl=${encodeURIComponent(listShortKey)}` +
                  `&dir=${encodeURIComponent(dirItem.path || '')}&root=0&page=1&num=100`;
                const dirRes = await safeFetch(dirUrl, {
                  method: 'GET',
                  requireTeraBoxHost: true,
                  timeoutMs: 3800,
                  headers: {
                    'User-Agent': BROWSER_UA,
                    Accept: 'application/json, text/plain, */*',
                    'X-Requested-With': 'XMLHttpRequest',
                    Referer: hostReferer,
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
            webHost,
            webHost === 'www.1024terabox.com' ? 'www.terabox.com' : 'www.1024terabox.com',
            exactEmbedSurl,
            pwd,
            uk,
            candidate.fsId || ''
          );
        }

        // Helper: Direct dlink (full original file). Note: on free TeraBox accounts dlink is throttled (~100 KB/s)
        // and often MKV/HEVC, so we run full-duration HLS first unless preferOriginal is explicitly requested.
        const tryDirectDlink = async (): Promise<ResolvedTeraBoxPayload | null> => {
          let dlinkCandidate = candidate?.dlink || '';
          if (!dlinkCandidate && candidate?.fsId && shareId && uk && infoSign && infoTimestamp && Date.now() < deadlineAt) {
            const dlHostCandidates = Array.from(new Set([webHost, 'www.1024terabox.com', 'www.terabox.com', 'www.1024tera.com', 'dm.terabox.com']));
            const dlResults = await Promise.allSettled(
              dlHostCandidates.map(async (dlHost) => {
                const dlWebHost = getCanonicalWebHost(dlHost);
                const dlSession = getOrCreateSession(dlWebHost);
                const dlCookie = dlSession.cookie || cookieHeader;
                const dlUrl =
                  `https://${dlHost}/share/download?app_id=250528&web=1&channel=dubox&clienttype=0` +
                  `&dp-logid=${encodeURIComponent(dlSession.dpLogId || fallbackDpLogId)}` +
                  `&jsToken=${encodeURIComponent(dlSession.jsToken)}` +
                  `&pcftoken=${encodeURIComponent(dlSession.pcfToken)}` +
                  `&shareid=${encodeURIComponent(shareId)}` +
                  `&sign=${encodeURIComponent(infoSign)}` +
                  `&timestamp=${encodeURIComponent(infoTimestamp)}` +
                  `&bdstoken=`;

                const dlBody = new URLSearchParams({
                  product: 'share',
                  nozip: '0',
                  fid_list: `[${candidate.fsId}]`,
                  uk,
                  primaryid: shareId,
                  ...(infoRandsk ? { sekey: infoRandsk } : {}),
                });

                const dlRes = await safeFetch(dlUrl, {
                  method: 'POST',
                  requireTeraBoxHost: true,
                  timeoutMs: 3500,
                  headers: {
                    'User-Agent': BROWSER_UA,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json, text/plain, */*',
                    'X-Requested-With': 'XMLHttpRequest',
                    Referer: dlSession.pageUrl || `https://${dlWebHost}/`,
                    ...(dlCookie ? { Cookie: dlCookie } : {}),
                  },
                  body: dlBody.toString(),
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
                  timeoutMs: 4200,
                  headers: {
                    'User-Agent': BROWSER_UA,
                    Referer: hostReferer,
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
                    referer: hostReferer,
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
                    streamQuality: 'Original',
                    _internal: { cacheId: streamId },
                  };
                }
              } catch {
                // try next probe variant
              }
            }
          }
          return null;
        };

        if (preferOriginal) {
          const directHit = await tryDirectDlink();
          if (directHit) return directHit;
        }

        // Strategy B: Full-duration HLS streams (4K/1080p/720p on Premium; fast universal H.264/AAC 480p on free/guest)
        if (candidate?.fsId && shareId && uk && Date.now() < deadlineAt) {
          const tsNow = Math.floor(Date.now() / 1000);
          const streamHosts = Array.from(
            new Set([webHost, 'www.1024terabox.com', 'www.terabox.com', 'www.1024tera.com', 'dm.1024terabox.com', 'dm.terabox.com'])
          );
          const hdProfiles: Array<{ endpointPath: string; clientType: number; quality: string; rank: number }> = [
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_4K', rank: 2160 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_1080', rank: 1080 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_FLV_264_1080', rank: 1070 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_720', rank: 720 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_FLV_264_720', rank: 710 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_MP4_264_720', rank: 700 },
          ];
          const sdFallbackProfiles: Array<{ endpointPath: string; clientType: number; quality: string; rank: number }> = [
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_480', rank: 480 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_FLV_264_480', rank: 470 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_MP4_264_480', rank: 460 },
            { endpointPath: '/share/streaming', clientType: 21, quality: 'M3U8_AUTO_360', rank: 360 },
          ];
          const previewFallbackProfiles: Array<{ endpointPath: string; clientType: number; quality: string; rank: number }> = [
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_4K', rank: 2160 },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_1080', rank: 1080 },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_720', rank: 720 },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_480', rank: 480 },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_FLV_264_480', rank: 470 },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_360', rank: 360 },
          ];
          const rankToQualityLabel = (rank: number): string => {
            if (rank >= 2160) return '4K';
            if (rank >= 1070) return '1080p';
            if (rank >= 700) return '720p';
            if (rank >= 460) return '480p';
            return '360p';
          };

          let shortFallback: {
            streamId: string;
            playlistText: string;
            segmentUrls: string[];
            cookieHeader: string;
            referer: string;
            totalDurationSec: number;
            rank: number;
          } | null = null;

          const probeHlsProfile = async (
            streamHost: string,
            prof: { endpointPath: string; clientType: number; quality: string; rank: number },
            streamSession: TeraBoxHostSession
          ) => {
            const streamCookie = streamSession.cookie || cookieHeader;
            const streamBrowserId = getCookieValue(streamCookie, 'browserid');
            const hlsSign = computeTeraBoxStreamSign(prof.clientType, 'dubox', streamBrowserId, tsNow);
            const refererUrl = streamSession.pageUrl || `https://${getCanonicalWebHost(streamHost)}/sharing/embed?surl=${encodeURIComponent(embedSurl)}`;
            const hlsEndpoint =
              `https://${streamHost}${prof.endpointPath}?uk=${encodeURIComponent(uk)}` +
              `&shareid=${encodeURIComponent(shareId)}` +
              `&type=${prof.quality}` +
              `&fid=${encodeURIComponent(candidate.fsId || '')}` +
              `&sign=${encodeURIComponent(hlsSign)}` +
              `&timestamp=${tsNow}` +
              `&jsToken=${encodeURIComponent(streamSession.jsToken)}` +
              `&pcftoken=${encodeURIComponent(streamSession.pcfToken)}` +
              `&dp-logid=${encodeURIComponent(streamSession.dpLogId || fallbackDpLogId)}` +
              `&esl=1&isplayer=1&ehps=1&clienttype=${prof.clientType}&app_id=250528&web=1&channel=dubox`;

            const hlsRes = await safeFetch(hlsEndpoint, {
              method: 'GET',
              requireTeraBoxHost: true,
              timeoutMs: 4200,
              headers: {
                'User-Agent': BROWSER_UA,
                Referer: refererUrl,
                ...(streamCookie ? { Cookie: streamCookie } : {}),
              },
            });

            let m3u8Text = await hlsRes.response.text();
            let playlistBaseUrl = hlsRes.finalUrl;
            if (!m3u8Text.trim().startsWith('#EXTM3U')) return null;

            const hasAudioMediaTracks = /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO/i.test(m3u8Text);
            let isLikelyCappedPreview = false;

            if (hasAudioMediaTracks) {
              m3u8Text = prioritizeHindiAudioInMasterM3u8(m3u8Text);
              const variants = extractVariantPlaylistUrls(m3u8Text, playlistBaseUrl);
              if (variants[0]) {
                try {
                  const subRes = await safeFetch(variants[0], {
                    method: 'GET',
                    requireTeraBoxHost: false,
                    timeoutMs: 3200,
                    headers: {
                      'User-Agent': BROWSER_UA,
                      Referer: refererUrl,
                      ...(streamCookie ? { Cookie: streamCookie } : {}),
                    },
                  });
                  const subText = await subRes.response.text();
                  if (subText.trim().startsWith('#EXTM3U') && !subText.includes('#EXT-X-STREAM-INF')) {
                    const subMeta = rewriteHlsPlaylist(subText, subRes.finalUrl, 'probe');
                    isLikelyCappedPreview = subMeta.segmentUrls.length <= 4 && subMeta.totalDurationSec <= 40;
                  }
                } catch {
                  // assume full stream if master probe timed out
                }
              }
            } else if (m3u8Text.includes('#EXT-X-STREAM-INF')) {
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
            if (!hasAudioMediaTracks) {
              isLikelyCappedPreview =
                !isStillMaster && rewritten.segmentUrls.length <= 4 && rewritten.totalDurationSec <= 40;
            }

            return {
              candidateId,
              rewritten,
              streamCookie,
              refererUrl,
              isLikelyCappedPreview,
              rank: prof.rank,
            };
          };

          for (const streamHost of streamHosts) {
            if (Date.now() > deadlineAt) break;
            const streamSession = getOrCreateSession(streamHost);

            for (const wave of [hdProfiles, sdFallbackProfiles]) {
              if (Date.now() > deadlineAt) break;
              const batchResults = await Promise.allSettled(
                wave.map((prof) => probeHlsProfile(streamHost, prof, streamSession))
              );
              const fullHits: Array<NonNullable<Awaited<ReturnType<typeof probeHlsProfile>>>> = [];
              for (const outcome of batchResults) {
                if (outcome.status !== 'fulfilled' || !outcome.value) continue;
                const hit = outcome.value;
                if (hit.isLikelyCappedPreview) {
                  if (
                    !shortFallback ||
                    hit.rewritten.totalDurationSec > shortFallback.totalDurationSec + 5 ||
                    (Math.abs(hit.rewritten.totalDurationSec - shortFallback.totalDurationSec) <= 5 &&
                      hit.rank > shortFallback.rank)
                  ) {
                    shortFallback = {
                      streamId: hit.candidateId,
                      playlistText: hit.rewritten.playlistText,
                      segmentUrls: hit.rewritten.segmentUrls,
                      cookieHeader: hit.streamCookie,
                      referer: hit.refererUrl,
                      totalDurationSec: hit.rewritten.totalDurationSec,
                      rank: hit.rank,
                    };
                  }
                  continue;
                }
                fullHits.push(hit);
              }
              if (fullHits.length > 0) {
                fullHits.sort((a, b) => b.rank - a.rank);
                const bestHit = fullHits[0];
                pruneCaches();
                HLS_CACHE.set(bestHit.candidateId, {
                  sourceUrl: rawUrl,
                  fid: candidate.fsId || targetFid,
                  playlistText: bestHit.rewritten.playlistText,
                  segmentUrls: bestHit.rewritten.segmentUrls,
                  cookieHeader: bestHit.streamCookie,
                  referer: bestHit.refererUrl,
                  createdAt: Date.now(),
                });
                return {
                  mode: 'hls',
                  hlsUrl: `/api/terabox/hls/${bestHit.candidateId}`,
                  ...discoveredEmbeds,
                  shareUrl,
                  title: candidate.filename,
                  activeFid: candidate.fsId || '',
                  files: discoveredFiles,
                  streamQuality: rankToQualityLabel(bestHit.rank),
                  _internal: { cacheId: bestHit.candidateId },
                };
              }
            }
          }

          if (!shortFallback && Date.now() < deadlineAt) {
            const fallbackHost = streamHosts[0];
            const streamSession = getOrCreateSession(fallbackHost);
            const fallbackResults = await Promise.allSettled(
              previewFallbackProfiles.map((prof) => probeHlsProfile(fallbackHost, prof, streamSession))
            );
            for (const outcome of fallbackResults) {
              if (outcome.status !== 'fulfilled' || !outcome.value) continue;
              const hit = outcome.value;
              if (
                !shortFallback ||
                hit.rewritten.totalDurationSec > shortFallback.totalDurationSec + 5 ||
                (Math.abs(hit.rewritten.totalDurationSec - shortFallback.totalDurationSec) <= 5 &&
                  hit.rank > shortFallback.rank)
              ) {
                shortFallback = {
                  streamId: hit.candidateId,
                  playlistText: hit.rewritten.playlistText,
                  segmentUrls: hit.rewritten.segmentUrls,
                  cookieHeader: hit.streamCookie,
                  referer: hit.refererUrl,
                  totalDurationSec: hit.rewritten.totalDurationSec,
                  rank: hit.rank,
                };
              }
            }
          }

          if (!preferHls && !preferOriginal) {
            const fallbackDirect = await tryDirectDlink();
            if (fallbackDirect) return fallbackDirect;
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
              streamQuality: rankToQualityLabel(shortFallback.rank),
              _internal: { cacheId: shortFallback.streamId },
            };
          }
        } else if (!preferHls && !preferOriginal) {
          const fallbackDirect = await tryDirectDlink();
          if (fallbackDirect) return fallbackDirect;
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
      const refreshed = isGoogleDriveUrl(entry.sourceUrl)
        ? await resolveGoogleDriveStream(entry.sourceUrl, true)
        : await resolveTeraBoxDirectStream(entry.sourceUrl, entry.fid, true);
      if (refreshed.mode === 'hls' && refreshed._internal?.cacheId) {
        const freshEntry = HLS_CACHE.get(refreshed._internal.cacheId);
        if (freshEntry) {
          const entryIsMedia = !entry.playlistText.includes('#EXT-X-STREAM-INF');
          const freshIsMaster = freshEntry.playlistText.includes('#EXT-X-STREAM-INF');
          if (entryIsMedia && freshIsMaster && freshEntry.segmentUrls[0]) {
            const subRes = await safeFetch(freshEntry.segmentUrls[0], {
              method: 'GET',
              requireTeraBoxHost: false,
              timeoutMs: 12000,
              headers: {
                'User-Agent': BROWSER_UA,
                Referer: freshEntry.referer,
                ...(freshEntry.referer.includes('drive.google.com')
                  ? { Origin: 'https://drive.google.com' }
                  : {}),
                ...(freshEntry.cookieHeader ? { Cookie: freshEntry.cookieHeader } : {}),
              },
            });
            if (subRes.response.ok) {
              const subText = await subRes.response.text();
              const rewrittenChild = rewriteHlsPlaylist(subText, subRes.finalUrl, crypto.randomUUID());
              entry.playlistText = rewrittenChild.playlistText;
              entry.segmentUrls = rewrittenChild.segmentUrls;
              entry.cookieHeader = freshEntry.cookieHeader;
              entry.referer = freshEntry.referer;
              entry.createdAt = Date.now();
              HLS_CACHE.delete(refreshed._internal.cacheId);
              return true;
            }
            await subRes.response.body?.cancel().catch(() => {});
          }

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

  app.get(['/manifest.json', '/manifest.webmanifest'], (req: Request, res: Response) => {
    const fileName = req.path.endsWith('.json') ? 'manifest.json' : 'manifest.webmanifest';
    const prodManifest = path.resolve(__dirname, 'dist', fileName);
    const devManifest = path.resolve(__dirname, 'public', fileName);
    const fallbackDev = path.resolve(__dirname, 'public', 'manifest.json');
    const manifestPath = fs.existsSync(prodManifest)
      ? prodManifest
      : (fs.existsSync(devManifest) ? devManifest : fallbackDev);
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(manifestPath);
  });

  let cachedSwGz: { key: string; raw: Buffer; gz: Buffer } | null = null;
  app.get('/sw.js', (req: Request, res: Response) => {
    const prodSw = path.resolve(__dirname, 'dist', 'sw.js');
    const devSw = path.resolve(__dirname, 'public', 'sw.js');
    const swPath = IS_PROD
      ? (fs.existsSync(prodSw) ? prodSw : devSw)
      : (fs.existsSync(devSw) ? devSw : prodSw);
    if (!fs.existsSync(swPath)) {
      res.status(404).send('Service worker not found.');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Vary', 'Accept-Encoding');
    try {
      const mtimeMs = fs.statSync(swPath).mtimeMs;
      const cacheKey = `${swPath}:${mtimeMs}`;
      if (!cachedSwGz || cachedSwGz.key !== cacheKey) {
        const raw = fs.readFileSync(swPath);
        cachedSwGz = { key: cacheKey, raw, gz: zlib.gzipSync(raw, { level: 6 }) };
      }
      if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(cachedSwGz.gz.length));
        res.status(200).end(cachedSwGz.gz);
        return;
      }
      res.setHeader('Content-Length', String(cachedSwGz.raw.length));
      res.status(200).end(cachedSwGz.raw);
    } catch {
      res.sendFile(swPath);
    }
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

  const AUTH_BRIDGE_TTL_MS = 5 * 60_000;
  interface AuthBridgeSession {
    sid: string;
    readSecret: string;
    status: 'pending' | 'ready';
    createdAt: number;
    idToken: string | null;
    accessToken: string | null;
    email: string | null;
    displayName: string | null;
  }
  const AUTH_BRIDGE_SESSIONS = new Map<string, AuthBridgeSession>();

  const pruneAuthBridgeSessions = (now = Date.now()): void => {
    for (const [key, sess] of AUTH_BRIDGE_SESSIONS.entries()) {
      if (now - sess.createdAt > AUTH_BRIDGE_TTL_MS) {
        AUTH_BRIDGE_SESSIONS.delete(key);
      }
    }
    while (AUTH_BRIDGE_SESSIONS.size > 500) {
      const oldest = AUTH_BRIDGE_SESSIONS.keys().next().value;
      if (!oldest) break;
      AUTH_BRIDGE_SESSIONS.delete(oldest);
    }
  };

  const timingSafeTokenEquals = (a: string, b: string): boolean => {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  };

  app.use('/api/auth/bridge', express.json({ limit: '32kb' }));

  app.post('/api/auth/bridge/init', (_req: Request, res: Response) => {
    pruneAuthBridgeSessions();
    const sid = crypto.randomBytes(16).toString('hex');
    const readSecret = crypto.randomBytes(24).toString('hex');
    AUTH_BRIDGE_SESSIONS.set(sid, {
      sid,
      readSecret,
      status: 'pending',
      createdAt: Date.now(),
      idToken: null,
      accessToken: null,
      email: null,
      displayName: null,
    });
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.json({ sid, readSecret, expiresInMs: AUTH_BRIDGE_TTL_MS });
  });

  app.post('/api/auth/bridge/complete', async (req: Request, res: Response) => {
    pruneAuthBridgeSessions();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const sid = typeof body.sid === 'string' ? body.sid.trim() : '';
    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
    const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
    const firebaseIdToken = typeof body.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().slice(0, 160) : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '';

    if (!/^[a-f0-9]{16,64}$/i.test(sid)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const session = AUTH_BRIDGE_SESSIONS.get(sid);
    if (!session || Date.now() - session.createdAt > AUTH_BRIDGE_TTL_MS) {
      if (session) AUTH_BRIDGE_SESSIONS.delete(sid);
      res.status(404).json({ error: 'Sign-in session expired. Please return to DramaNitam and try again.' });
      return;
    }
    if ((!idToken && !accessToken) || idToken.length > 16384 || accessToken.length > 16384) {
      res.status(400).json({ error: 'Missing or invalid Google credential.' });
      return;
    }

    session.status = 'ready';
    session.idToken = idToken || null;
    session.accessToken = accessToken || null;
    session.email = email || null;
    session.displayName = displayName || null;

    if (firebaseIdToken) {
      const verified = await verifyFirebaseUserToken(firebaseIdToken);
      if (verified?.uid && verified.email) {
        upsertRegisteredUser(
          {
            uid: verified.uid,
            email: verified.email,
            name: verified.displayName || displayName || verified.email.split('@')[0],
            provider: 'google',
          },
          true
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.json({ ok: true });
  });

  app.get('/api/auth/bridge/status', (req: Request, res: Response) => {
    pruneAuthBridgeSessions();
    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');

    if (!/^[a-f0-9]{16,64}$/i.test(sid) || !token) {
      res.json({ status: 'expired' });
      return;
    }
    const session = AUTH_BRIDGE_SESSIONS.get(sid);
    if (!session || Date.now() - session.createdAt > AUTH_BRIDGE_TTL_MS) {
      if (session) AUTH_BRIDGE_SESSIONS.delete(sid);
      res.json({ status: 'expired' });
      return;
    }
    if (!timingSafeTokenEquals(token, session.readSecret)) {
      res.status(403).json({ status: 'unauthorized' });
      return;
    }
    if (session.status !== 'ready') {
      res.json({ status: 'pending' });
      return;
    }

    const payload = {
      status: 'ready',
      idToken: session.idToken,
      accessToken: session.accessToken,
      email: session.email,
      displayName: session.displayName,
    };
    AUTH_BRIDGE_SESSIONS.delete(sid);
    res.json(payload);
  });

  app.post('/api/auth/bridge/cancel', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const sid = typeof body.sid === 'string' ? body.sid.trim() : '';
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (/^[a-f0-9]{16,64}$/i.test(sid) && token) {
      const session = AUTH_BRIDGE_SESSIONS.get(sid);
      if (session && timingSafeTokenEquals(token, session.readSecret)) {
        AUTH_BRIDGE_SESSIONS.delete(sid);
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  app.get('/api/auth/bridge-page', (req: Request, res: Response) => {
    pruneAuthBridgeSessions();
    const rawSid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const validSid = /^[a-f0-9]{16,64}$/i.test(rawSid) ? rawSid : '';
    const isCustomTabMode = req.query.mode === 'customtab';
    const session = validSid ? AUTH_BRIDGE_SESSIONS.get(validSid) : undefined;
    const isValidSession = Boolean(session && Date.now() - session.createdAt <= AUTH_BRIDGE_TTL_MS);
    const returnHref = isCustomTabMode
      ? `dramanitam://auth-callback?sid=${encodeURIComponent(validSid)}`
      : 'intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=com.dramanitam.app;end';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

    res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>DramaNitam — Choose Google Account</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100dvh;
      background: #09090d;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #12121a;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 20px;
      padding: 24px 20px;
      box-shadow: 0 18px 50px rgba(0,0,0,0.55);
      text-align: center;
    }
    .logo {
      width: 56px;
      height: 56px;
      border-radius: 14px;
      margin: 0 auto 14px;
      display: block;
    }
    h1 {
      font-size: 1.25rem;
      font-weight: 800;
      margin-bottom: 8px;
      letter-spacing: -0.02em;
    }
    p {
      font-size: 0.9rem;
      color: #94a3b8;
      line-height: 1.5;
      margin-bottom: 18px;
    }
    .btn {
      width: 100%;
      min-height: 48px;
      border: none;
      border-radius: 14px;
      font-size: 0.95rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      text-decoration: none;
      padding: 12px 18px;
      color: #fff;
      background: linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%);
      box-shadow: 0 8px 24px rgba(236, 72, 153, 0.28);
    }
    .btn:disabled {
      opacity: 0.65;
      cursor: default;
    }
    .status {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 12px;
      font-size: 0.84rem;
      line-height: 1.45;
      display: none;
      word-break: break-word;
    }
    .status.show { display: block; }
    .status.err {
      background: rgba(239,68,68,0.12);
      border: 1px solid rgba(239,68,68,0.35);
      color: #fca5a5;
    }
    .status.ok {
      background: rgba(16,185,129,0.14);
      border: 1px solid rgba(16,185,129,0.35);
      color: #6ee7b7;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <main class="card">
    <img class="logo" src="/pwa-192x192.png?v=2" alt="DramaNitam" />
    <h1 id="title">${isValidSession ? 'Connect with Gmail' : 'Sign-In Session Expired'}</h1>
    <p id="subtitle">${isValidSession
      ? 'Tap below to choose any Gmail account already signed into this device — no password required.'
      : 'Please return to the DramaNitam app and tap Continue with Google again.'}</p>

    <button id="pick-btn" class="btn ${isValidSession ? '' : 'hidden'}" type="button">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.35 11.1h-9.17v2.73h6.51c-.33 3.81-3.5 5.44-6.5 5.44C8.36 19.27 5 16.25 5 12c0-4.1 3.2-7.27 7.2-7.27 3.09 0 4.9 1.97 4.9 1.97L19 4.72S16.56 2 12.1 2C6.42 2 2.03 6.8 2.03 12c0 5.05 4.13 10 10.22 10 5.35 0 9.25-3.67 9.25-9.09 0-1.15-.15-1.81-.15-1.81Z"/></svg>
      <span>Connect with Gmail</span>
    </button>

    <a id="return-btn" class="btn hidden" href="${returnHref}">
      Return to DramaNitam App
    </a>

    <div id="status-box" class="status"></div>
  </main>

  <script type="module">
    import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
    import {
      getAuth,
      GoogleAuthProvider,
      signInWithPopup,
      signInWithRedirect,
      getRedirectResult
    } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';

    const SID = ${JSON.stringify(isValidSession ? validSid : '')};
    const IS_CUSTOM_TAB = ${JSON.stringify(isCustomTabMode)};
    const RETURN_HREF = ${JSON.stringify(returnHref)};
    const pickBtn = document.getElementById('pick-btn');
    const returnBtn = document.getElementById('return-btn');
    const titleEl = document.getElementById('title');
    const subtitleEl = document.getElementById('subtitle');
    const statusBox = document.getElementById('status-box');

    function setStatus(text, kind) {
      statusBox.textContent = text;
      statusBox.className = 'status show ' + kind;
    }

    if (SID) {
      const app = initializeApp({
        apiKey: ${JSON.stringify(FIREBASE_WEB_API_KEY)},
        authDomain: "dramanitam-92097.firebaseapp.com",
        projectId: "dramanitam-92097",
        storageBucket: "dramanitam-92097.firebasestorage.app",
        messagingSenderId: "212260431886",
        appId: "1:212260431886:web:a596c4346890773967b45f"
      });
      const auth = getAuth(app);

      function buildProvider() {
        const provider = new GoogleAuthProvider();
        provider.addScope('email');
        provider.addScope('profile');
        provider.setCustomParameters({ prompt: 'select_account' });
        return provider;
      }

      async function finishWithCredential(result) {
        const cred = GoogleAuthProvider.credentialFromResult(result);
        const idToken = cred && cred.idToken ? cred.idToken : '';
        const accessToken = cred && cred.accessToken ? cred.accessToken : '';
        if (!idToken && !accessToken) {
          throw new Error('Google did not return an authentication token. Please try again.');
        }
        let firebaseIdToken = '';
        try {
          if (result.user && typeof result.user.getIdToken === 'function') {
            firebaseIdToken = await result.user.getIdToken();
            if (!firebaseIdToken) {
              firebaseIdToken = await result.user.getIdToken(true);
            }
          }
        } catch {}

        const fallbackEmail = (result.user && (result.user.email || (result.user.providerData && result.user.providerData[0] && result.user.providerData[0].email))) || '';
        const fallbackName = (result.user && (result.user.displayName || (result.user.providerData && result.user.providerData[0] && result.user.providerData[0].displayName))) || '';

        const resp = await fetch('/api/auth/bridge/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sid: SID,
            idToken,
            accessToken,
            firebaseIdToken,
            email: fallbackEmail,
            displayName: fallbackName
          })
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || 'Failed to hand off account to DramaNitam.');
        }

        pickBtn.classList.add('hidden');
        returnBtn.classList.remove('hidden');
        titleEl.textContent = 'Google Account Connected';
        const accountLabel = result.user && (result.user.email || result.user.displayName)
          ? (result.user.email || result.user.displayName)
          : 'your Google account';
        subtitleEl.textContent = 'Connected ' + accountLabel + '. Returning to DramaNitam...';
        setStatus('Ready! Returning to the DramaNitam app now.', 'ok');
        if (IS_CUSTOM_TAB) {
          setTimeout(() => {
            window.location.href = RETURN_HREF;
          }, 120);
        } else {
          setTimeout(() => {
            try { window.close(); } catch {}
          }, 500);
        }
      }

      let inFlight = false;
      async function launchChooser(isAuto) {
        if (inFlight) return;
        inFlight = true;
        pickBtn.disabled = true;
        if (!isAuto) statusBox.className = 'status';
        const provider = buildProvider();
        try {
          const result = await signInWithPopup(auth, provider);
          await finishWithCredential(result);
        } catch (err) {
          const code = err && err.code ? err.code : '';
          if (isAuto && (code === 'auth/popup-blocked' || code === 'auth/cancelled-popup-request')) {
            return;
          }
          if (!isAuto && (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment')) {
            try {
              await signInWithRedirect(auth, provider);
              return;
            } catch (rErr) {
              setStatus((rErr && rErr.message) || 'Could not open Google account chooser.', 'err');
            }
          } else if (code === 'auth/popup-closed-by-user') {
            setStatus('Window closed before selecting an account. Tap the button above to try again.', 'err');
          } else {
            setStatus((err && err.message) || 'Google sign-in failed.', 'err');
          }
        } finally {
          inFlight = false;
          pickBtn.disabled = false;
        }
      }

      getRedirectResult(auth)
        .then((res) => {
          if (res && res.user) {
            return finishWithCredential(res);
          }
        })
        .catch((err) => {
          if (err && err.code && err.code !== 'auth/no-auth-event') {
            setStatus(err.message || 'Google sign-in failed.', 'err');
          }
        });

      pickBtn.addEventListener('click', () => {
        void launchChooser(false);
      });

      setTimeout(() => {
        void launchChooser(true);
      }, 160);
    } else {
      returnBtn.classList.remove('hidden');
    }
  </script>
</body>
</html>`);
  });

  app.use('/api/notifications', express.json({ limit: '64kb' }));

  let cachedAppVersionMeta: {
    key: string;
    version: string;
    versionNumber: number;
    buildId: string;
    updatedAt: number;
    rawSizeBytes: number;
    sizeBytes: number;
    sizeMB: string;
  } | null = null;
  function getCurrentAppVersionMeta() {
    const swPath = path.resolve(__dirname, 'public', 'sw.js');
    const adFramePath = path.resolve(__dirname, 'public', 'ad-frame.html');
    const distIndexPath = path.resolve(__dirname, 'dist', 'index.html');
    const rootIndexPath = path.resolve(__dirname, 'index.html');
    const indexPath = fs.existsSync(distIndexPath) ? distIndexPath : rootIndexPath;
    const distAssetsDir = path.resolve(__dirname, 'dist', 'assets');
    const assetPaths: string[] = [];
    if (fs.existsSync(distIndexPath) && fs.existsSync(distAssetsDir)) {
      try {
        for (const name of fs.readdirSync(distAssetsDir)) {
          if (/\.(js|mjs|css)$/i.test(name)) {
            assetPaths.push(path.join(distAssetsDir, name));
          }
        }
        assetPaths.sort();
      } catch { /* ignore */ }
    }
    let swMtime = 0;
    let adFrameMtime = 0;
    let idxMtime = 0;
    const assetKeyParts: string[] = [];
    let maxAssetMtime = 0;
    try { swMtime = fs.statSync(swPath).mtimeMs; } catch { /* ignore */ }
    try { adFrameMtime = fs.statSync(adFramePath).mtimeMs; } catch { /* ignore */ }
    try { idxMtime = fs.statSync(indexPath).mtimeMs; } catch { /* ignore */ }
    for (const ap of assetPaths) {
      try {
        const mt = fs.statSync(ap).mtimeMs;
        assetKeyParts.push(`${path.basename(ap)}:${mt}`);
        if (mt > maxAssetMtime) maxAssetMtime = mt;
      } catch { /* ignore */ }
    }
    const cacheKey = `${swPath}:${swMtime}|${adFramePath}:${adFrameMtime}|${indexPath}:${idxMtime}|${assetKeyParts.join(',')}`;
    if (cachedAppVersionMeta && cachedAppVersionMeta.key === cacheKey) {
      return cachedAppVersionMeta;
    }
    let version = 'v1';
    let rawSizeBytes = 0;
    let sizeBytes = 0;
    const hash = crypto.createHash('sha256');
    const addMeasuredFile = (filePath: string, parseVersion = false) => {
      try {
        const buf = fs.readFileSync(filePath);
        rawSizeBytes += buf.length;
        sizeBytes += zlib.gzipSync(buf, { level: 6 }).length;
        hash.update(buf);
        if (parseVersion) {
          const m = buf.toString('utf8').match(/const\s+CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
          if (m?.[1]) version = m[1];
        }
      } catch { /* ignore */ }
    };
    addMeasuredFile(swPath, true);
    addMeasuredFile(indexPath, false);
    addMeasuredFile(adFramePath, false);
    for (const ap of assetPaths) {
      addMeasuredFile(ap, false);
    }
    const numMatch = version.match(/v(\d+)$/i);
    const versionNumber = numMatch ? Math.max(1, parseInt(numMatch[1], 10) || 1) : 1;
    const sizeMB = `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
    const shortHash = hash.digest('hex').slice(0, 12);
    const buildId = `${version}-${shortHash}`;
    cachedAppVersionMeta = {
      key: cacheKey,
      version,
      versionNumber,
      buildId,
      updatedAt: Math.round(Math.max(swMtime, adFrameMtime, idxMtime, maxAssetMtime) || Date.now()),
      rawSizeBytes,
      sizeBytes,
      sizeMB
    };
    return cachedAppVersionMeta;
  }

  app.get('/api/app/version', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    const meta = getCurrentAppVersionMeta();
    res.json({
      ok: true,
      version: meta.version,
      versionNumber: meta.versionNumber,
      buildId: meta.buildId,
      updatedAt: meta.updatedAt,
      rawSizeBytes: meta.rawSizeBytes,
      sizeBytes: meta.sizeBytes,
      sizeMB: meta.sizeMB
    });
  });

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
      if (!isValidPublicPushEndpoint(endpoint) || !p256dh || p256dh.length > 512 || !authKey || authKey.length > 256) {
        res.status(400).json({ error: 'Invalid push subscription.' });
        return;
      }

      const verifiedUser = body.idToken ? await verifyFirebaseUserToken(body.idToken) : null;
      const isAdmin = isVerifiedAdminUser(verifiedUser);
      const cleanDeviceId = typeof body.deviceId === 'string' && /^[a-zA-Z0-9_-]{3,128}$/.test(body.deviceId.trim())
        ? body.deviceId.trim()
        : null;
      if (cleanDeviceId) {
        for (const [ep, existing] of PUSH_SUBSCRIPTIONS.entries()) {
          if (ep !== endpoint && existing.deviceId === cleanDeviceId) {
            PUSH_SUBSCRIPTIONS.delete(ep);
          }
        }
      }
      const record: StoredPushSubscription = {
        endpoint,
        subscription: {
          endpoint,
          expirationTime: sub?.expirationTime ?? null,
          keys: { p256dh, auth: authKey },
        },
        uid: verifiedUser?.uid || null,
        deviceId: cleanDeviceId,
        isAdmin,
        isStandalone: Boolean(body.isStandalone),
        updatedAt: Date.now(),
      };
      PUSH_SUBSCRIPTIONS.set(endpoint, record);
      saveStoredPushSubscriptions();
      res.json({ ok: true, isAdmin, totalSubscribers: PUSH_SUBSCRIPTIONS.size });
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

  app.get('/api/notifications/recent', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawSince = Number(req.query.since);
    const sinceMs = Number.isFinite(rawSince) && rawSince > 0 ? rawSince : 0;
    const items = sinceMs > 0
      ? RECENT_NOTIFICATIONS.filter((n) => n.createdAt > sinceMs)
      : RECENT_NOTIFICATIONS.slice(-20);
    res.json({
      serverTime: Date.now(),
      notifications: items,
    });
  });

  app.get('/api/notifications/stats', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    let adminSubscribers = 0;
    let standaloneSubscribers = 0;
    for (const sub of PUSH_SUBSCRIPTIONS.values()) {
      if (sub.isAdmin) adminSubscribers += 1;
      if (sub.isStandalone) standaloneSubscribers += 1;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      totalSubscribers: PUSH_SUBSCRIPTIONS.size,
      adminSubscribers,
      viewerSubscribers: Math.max(0, PUSH_SUBSCRIPTIONS.size - adminSubscribers),
      standaloneSubscribers,
      recentCount: RECENT_NOTIFICATIONS.length,
      hasEnvVapid: Boolean(String(process.env.VAPID_PUBLIC_KEY || '').trim() && String(process.env.VAPID_PRIVATE_KEY || '').trim()),
    });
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
      type?: 'drama' | 'episode' | 'custom';
      dramaId?: string;
      dramaTitle?: string;
      dramaDescription?: string;
      customTitle?: string;
      customBody?: string;
      episodeId?: string;
      episodeCount?: number;
      startEp?: number;
      endEp?: number;
      seasonNumber?: number | null;
      posterUrl?: string;
    };

    const kind = body.type === 'episode' ? 'episode' : (body.type === 'custom' ? 'custom' : 'drama');
    const dramaId = String(body.dramaId || '').trim();
    if (!dramaId && kind !== 'custom') {
      res.status(400).json({ error: 'dramaId is required.' });
      return;
    }

    const notifId = String(body.notifId || `notif_${Date.now()}`).slice(0, 128);
    const rawTitle = String(body.dramaTitle || '').trim();
    const rawDesc = String(body.dramaDescription || '').replace(/\s+/g, ' ').trim();
    const displayDramaTitle = rawTitle || 'DramaNitam Series';
    const epCount = Math.max(0, Number(body.episodeCount) || 0);
    const startEp = Math.max(1, Number(body.startEp) || 1);
    const endEp = Math.max(startEp, Number(body.endEp) || startEp);
    const seasonNum = Number.isInteger(body.seasonNumber) && Number(body.seasonNumber) > 1 ? Number(body.seasonNumber) : null;
    const seasonPrefix = seasonNum ? `Season ${String(seasonNum).padStart(2, '0')} · ` : '';

    let notifTitle = 'New Drama on DramaNitam';
    let notifBody = `${displayDramaTitle} is now available to watch.`;
    if (body.customTitle && body.customTitle.trim()) {
      notifTitle = body.customTitle.trim().slice(0, 120);
      notifBody = (body.customBody && body.customBody.trim())
        ? body.customBody.trim().slice(0, 240)
        : 'Tap to open DramaNitam.';
    } else if (kind === 'drama') {
      if (epCount > 0) {
        notifTitle = rawTitle ? `New Drama: ${rawTitle}` : 'New Drama Posted';
        notifBody = `${epCount} ${epCount === 1 ? 'episode' : 'episodes'} ready to stream now.`;
      } else {
        notifTitle = rawTitle ? `New Drama: ${rawTitle}` : 'New Drama Posted';
        notifBody = rawDesc
          ? rawDesc.slice(0, 140)
          : 'Tap to view details and watch on DramaNitam.';
      }
    } else {
      notifTitle = rawTitle ? `${rawTitle} · New ${epCount > 1 ? 'Episodes' : 'Episode'}` : `New ${epCount > 1 ? 'Episodes' : 'Episode'} Posted`;
      notifBody = epCount > 1
        ? `${seasonPrefix}Episodes ${startEp}–${endEp} are now streaming.`
        : `${seasonPrefix}Episode ${startEp} is now streaming.`;
    }

    const targetUrl = dramaId
      ? (body.episodeId
        ? `/?drama=${encodeURIComponent(dramaId)}&ep=${encodeURIComponent(String(body.episodeId))}`
        : `/?drama=${encodeURIComponent(dramaId)}`)
      : '/';

    const safePoster = sanitizeNotificationPosterUrl(body.posterUrl);
    const alreadySent = RECENT_NOTIFICATIONS.find((n) => n.id === notifId);
    if (alreadySent) {
      res.json({ ok: true, deduped: true, sent: 0, totalSubscribers: PUSH_SUBSCRIPTIONS.size, removed: 0, notification: alreadySent });
      return;
    }

    const storedItem: StoredReleaseNotification = {
      id: notifId,
      type: kind,
      title: notifTitle,
      body: notifBody,
      dramaId,
      episodeId: body.episodeId ? String(body.episodeId) : null,
      posterUrl: safePoster,
      url: targetUrl,
      createdAt: Date.now(),
    };
    RECENT_NOTIFICATIONS.push(storedItem);
    saveRecentNotifications();

    const pushPayload = JSON.stringify({
      id: notifId,
      type: kind,
      title: notifTitle,
      body: notifBody,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      ...(safePoster ? { image: safePoster } : {}),
      tag: notifId,
      url: targetUrl,
      dramaId: dramaId || null,
      episodeId: body.episodeId ? String(body.episodeId) : null,
      createdAt: storedItem.createdAt,
    });

    let sent = 0;
    let failed = 0;
    let removed = 0;
    const toDelete: string[] = [];
    const errorCodes: Record<string, number> = {};

    const targets: StoredPushSubscription[] = Array.from(PUSH_SUBSCRIPTIONS.values());

    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await webpush.sendNotification(target.subscription, pushPayload, {
            TTL: 86400,
            urgency: 'high',
            headers: {
              Urgency: 'high',
            },
          });
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const statusCode = (err as { statusCode?: number })?.statusCode;
          const codeKey = statusCode ? String(statusCode) : 'network';
          errorCodes[codeKey] = (errorCodes[codeKey] || 0) + 1;
          if (statusCode === 404 || statusCode === 410) {
            toDelete.push(target.endpoint);
          }
        }
      })
    );

    if (failed > 0) {
      console.warn('[push] broadcast delivery failures:', {
        notifId,
        sent,
        failed,
        removedCandidates: toDelete.length,
        errorCodes,
      });
    }

    if (toDelete.length > 0) {
      toDelete.forEach((ep) => {
        if (PUSH_SUBSCRIPTIONS.delete(ep)) removed += 1;
      });
      saveStoredPushSubscriptions();
    }

    res.json({ ok: true, sent, failed, totalSubscribers: targets.length, removed, errorCodes, notification: storedItem });
  });

  app.use('/api/presence', express.text({ type: ['text/plain', 'application/json', '*/*'], limit: '16kb' }));

  app.post('/api/presence/heartbeat', async (req: Request, res: Response) => {
    try {
      const body = parsePresenceJsonBody(req);
      const deviceId = String(body.deviceId || '').trim();
      if (!/^[a-zA-Z0-9_-]{3,128}$/.test(deviceId)) {
        res.status(400).json({ error: 'Invalid deviceId.' });
        return;
      }

      const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
      const verifiedUser = idToken ? await verifyFirebaseUserToken(idToken) : null;
      const isAdmin = isVerifiedAdminUser(verifiedUser);

      const allowedRoutes = new Set(['home', 'details', 'player', 'mylist', 'history', 'profile', 'admin']);
      const rawRoute = String(body.route || 'home').trim().toLowerCase();
      const route = allowedRoutes.has(rawRoute) ? rawRoute : 'home';

      const rawDramaTitle = typeof body.dramaTitle === 'string' ? body.dramaTitle.trim().slice(0, 120) : '';
      const allowedPlatforms = new Set(['android-app', 'pwa', 'web']);
      const rawPlatform = String(body.platform || 'web').trim().toLowerCase();
      const platform = allowedPlatforms.has(rawPlatform) ? rawPlatform : 'web';

      const clientName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '';
      const resolvedName = verifiedUser
        ? (verifiedUser.displayName || clientName || verifiedUser.email.split('@')[0] || 'Viewer')
        : null;

      const now = Date.now();
      pruneExpiredActivePresence(now);
      const existing = ACTIVE_PRESENCE.get(deviceId);
      ACTIVE_PRESENCE.set(deviceId, {
        deviceId,
        uid: verifiedUser?.uid || null,
        email: verifiedUser?.email || null,
        name: resolvedName,
        signedIn: Boolean(verifiedUser?.uid),
        isAdmin,
        route,
        dramaTitle: rawDramaTitle || null,
        platform,
        firstSeenAt: existing ? existing.firstSeenAt : now,
        lastSeenAt: now,
      });

      if (verifiedUser?.uid && verifiedUser.email) {
        upsertRegisteredUser(
          {
            uid: verifiedUser.uid,
            email: verifiedUser.email,
            name: resolvedName || verifiedUser.email.split('@')[0],
            provider: verifiedUser.provider || 'auth',
          },
          false
        );
      }

      if (!isAdmin) {
        const dateKey = sanitizeDateKey(body.localDate);
        const rawHour = Number(body.localHour);
        const hour = Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23 ? rawHour : new Date().getUTCHours();
        recordAnalyticsEvent({
          kind: 'visit',
          dateKey,
          hour,
          deviceId,
          country: resolveCountryFromRequest(req, body.timeZone),
          source: resolveTrafficSourceFromInput(body.referrer, req.get('host')),
        });
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true });
    } catch {
      res.status(400).json({ error: 'Invalid presence payload.' });
    }
  });

  app.post('/api/presence/leave', (req: Request, res: Response) => {
    const body = parsePresenceJsonBody(req);
    const deviceId = String(body.deviceId || '').trim();
    if (/^[a-zA-Z0-9_-]{3,128}$/.test(deviceId)) {
      ACTIVE_PRESENCE.delete(deviceId);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  app.use('/api/users', express.json({ limit: '16kb' }));
  app.post('/api/users/register-sync', async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '';
    const provider = typeof body.provider === 'string' ? body.provider.trim().slice(0, 32) : 'google';
    const verified = await verifyFirebaseUserToken(idToken);
    if (!verified?.uid || !verified.email) {
      res.status(401).json({ error: 'Valid Firebase authentication token is required.' });
      return;
    }
    const saved = upsertRegisteredUser(
      {
        uid: verified.uid,
        email: verified.email,
        name: displayName || verified.displayName || verified.email.split('@')[0],
        provider,
      },
      true
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, user: saved });
  });

  app.use('/api/profile', express.json({ limit: '96kb' }));
  app.get('/api/profile/avatar', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = await verifyFirebaseUserToken(token);
    if (!verified?.uid || !VALID_AVATAR_UID_RE.test(verified.uid)) {
      res.status(401).json({ error: 'Valid Firebase authentication token is required.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, avatarUrl: USER_AVATARS.get(verified.uid) || null });
  });

  app.post('/api/profile/avatar', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = await verifyFirebaseUserToken(token);
    if (!verified?.uid || !VALID_AVATAR_UID_RE.test(verified.uid)) {
      res.status(401).json({ error: 'Valid Firebase authentication token is required.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cleanUrl = sanitizeUserAvatarDataUrl(body.avatarUrl);
    if (!cleanUrl) {
      res.status(400).json({ error: 'Please upload a valid JPEG, PNG, or WebP image (max 64 KB).' });
      return;
    }
    USER_AVATARS.set(verified.uid, cleanUrl);
    saveUserAvatars();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, avatarUrl: cleanUrl });
  });

  app.delete('/api/profile/avatar', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = await verifyFirebaseUserToken(token);
    if (!verified?.uid || !VALID_AVATAR_UID_RE.test(verified.uid)) {
      res.status(401).json({ error: 'Valid Firebase authentication token is required.' });
      return;
    }
    if (USER_AVATARS.delete(verified.uid)) {
      saveUserAvatars();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, avatarUrl: null });
  });

  app.use('/api/analytics', express.text({ type: ['text/plain', 'application/json', '*/*'], limit: '16kb' }));
  app.post('/api/analytics/event', (req: Request, res: Response) => {
    try {
      const body = parsePresenceJsonBody(req);
      const kind = body.kind === 'error' ? 'error' : 'visit';
      const dateKey = sanitizeDateKey(body.localDate);
      const rawHour = Number(body.localHour);
      const hour = Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23 ? rawHour : new Date().getUTCHours();
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 128) : '';
      recordAnalyticsEvent({
        kind,
        dateKey,
        hour,
        deviceId,
        country: resolveCountryFromRequest(req, body.timeZone),
        source: resolveTrafficSourceFromInput(body.referrer, req.get('host')),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true });
    } catch {
      res.status(400).json({ error: 'Invalid analytics payload.' });
    }
  });

  app.get('/api/admin/registered-users', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    const users = Array.from(REGISTERED_USERS.values())
      .map((u) => ({
        ...u,
        avatarUrl: USER_AVATARS.get(u.uid) || null,
      }))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
    const avatarsByUid: Record<string, string> = {};
    for (const [uid, url] of USER_AVATARS.entries()) {
      avatarsByUid[uid] = url;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, users, avatarsByUid });
  });

  app.delete('/api/admin/registered-users/:uid', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    const uid = String(req.params.uid || '').trim();
    if (!uid) {
      res.status(400).json({ error: 'Missing uid.' });
      return;
    }
    const target = REGISTERED_USERS.get(uid);
    if (target && target.email.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
      res.status(400).json({ error: 'Cannot remove admin user.' });
      return;
    }
    REGISTERED_USERS.delete(uid);
    REMOVED_USER_AT_MS.set(uid, Date.now());
    saveRegisteredUsers();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  app.get('/api/admin/analytics', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }

    const todayKey = sanitizeDateKey(req.query.dateKey);
    const todayRec = getOrCreateDailyAnalytics(todayKey);
    const now = Date.now();
    pruneExpiredActivePresence(now);
    const liveViewers = Array.from(ACTIVE_PRESENCE.values()).filter((v) => !v.isAdmin);
    const activeNow = liveViewers.length;

    const totalTodayVisits = Math.max(todayRec.visits, todayRec.uniqueVisitors.length, liveViewers.length > 0 ? liveViewers.length : 0);
    const todayErrRateNum = totalTodayVisits > 0 ? (todayRec.errors / totalTodayVisits) * 100 : 0;

    let peakHourIdx = -1;
    let peakHourVisits = 0;
    todayRec.hourlyVisits.forEach((count, h) => {
      if (count > peakHourVisits) {
        peakHourVisits = count;
        peakHourIdx = h;
      }
    });

    const todayCountryEntries = Object.entries(todayRec.countries)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, visits]) => ({
        name,
        visits,
        pct: totalTodayVisits > 0 ? `${((visits / totalTodayVisits) * 100).toFixed(1)}%` : '0%',
      }));

    const todaySourceEntries = Object.entries(todayRec.sources)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([source, visits]) => ({
        source,
        visits,
        pct: totalTodayVisits > 0 ? `${((visits / totalTodayVisits) * 100).toFixed(1)}%` : '0%',
      }));

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      today: {
        dateKey: todayKey,
        dateLabel: formatShortDateLabel(todayKey),
        visits: totalTodayVisits,
        uniqueVisitors: Math.max(todayRec.uniqueVisitors.length, activeNow),
        errors: todayRec.errors,
        errorRate: `${todayErrRateNum.toFixed(2)}%`,
        activeNow,
        peakHourLabel: peakHourIdx >= 0 ? formatHourBucketLabel(peakHourIdx) : 'Just now',
        peakHourVisits,
        countriesCount: todayCountryEntries.length,
        topCountry: todayCountryEntries[0]?.name || 'None yet',
        countries: todayCountryEntries,
        sources: todaySourceEntries,
        hourlyVisits: todayRec.hourlyVisits,
      },
      updatedAtMs: Math.max(todayRec.updatedAtMs, now),
    });
  });

  app.get('/api/admin/active-users', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }

    const now = Date.now();
    pruneExpiredActivePresence(now);

    const allActive = Array.from(ACTIVE_PRESENCE.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    const viewers = allActive.filter((r) => !r.isAdmin);
    const signedInCount = viewers.filter((r) => r.signedIn).length;
    const guestCount = viewers.length - signedInCount;
    const adminOnlineCount = allActive.length - viewers.length;

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      activeViewersCount: viewers.length,
      signedInCount,
      guestCount,
      adminOnlineCount,
      totalOnlineCount: allActive.length,
      windowSec: Math.round(ACTIVE_PRESENCE_TTL_MS / 1000),
      viewers: viewers.slice(0, 200).map((v) => ({
        deviceId: v.deviceId,
        signedIn: v.signedIn,
        name: v.name || 'Guest Viewer',
        email: v.email,
        uid: v.uid,
        route: v.route,
        dramaTitle: v.dramaTitle,
        platform: v.platform,
        firstSeenAt: v.firstSeenAt,
        lastSeenAt: v.lastSeenAt,
      })),
    });
  });

  app.get(['/DramaNitam.apk', '/api/android/DramaNitam.apk'], (req: Request, res: Response) => {
    const rawS = typeof req.query.s === 'string' ? req.query.s.trim() : '';
    const rawDrama = typeof req.query.drama === 'string' ? req.query.drama.trim() : '';
    const rawEp = typeof req.query.ep === 'string' ? req.query.ep.trim() : '';
    if (rawS) {
      const resolved = resolveShareTarget(rawS, rawEp);
      if (resolved) {
        recordPendingInstallShare(req, resolved);
      }
    } else if (rawDrama && VALID_DRAMA_ID_RE.test(rawDrama)) {
      recordPendingInstallShare(req, { dramaId: rawDrama, episodeId: rawEp });
    }
    const prodApk = path.resolve(__dirname, 'dist', 'DramaNitam.apk');
    const devApk = path.resolve(__dirname, 'public', 'DramaNitam.apk');
    const isProd = process.env.NODE_ENV === 'production';
    const apkPath = isProd
      ? (fs.existsSync(prodApk) ? prodApk : devApk)
      : (fs.existsSync(devApk) ? devApk : prodApk);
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
          allowMixedContent: false,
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
        appVersionName: '2.0.7',
        appVersionCode: 9,
        orientation: 'portrait',
        webManifestUrl: `${appOrigin}/manifest.json`,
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

    const builtApkCandidates = [
      path.resolve(__dirname, 'APK_DOWNLOAD', 'DramaNitam.apk'),
      path.resolve(__dirname, '.build-outputs', 'DramaNitam.apk'),
      path.resolve(__dirname, 'public', 'DramaNitam.apk'),
      path.resolve(__dirname, 'APK_DOWNLOAD', 'app-debug.apk'),
      path.resolve(__dirname, '.build-outputs', 'app-debug.apk'),
    ];
    const resolvedBuiltApk = builtApkCandidates.find((p) => fs.existsSync(p));
    if (resolvedBuiltApk) {
      const apkBytes = fs.readFileSync(resolvedBuiltApk);
      entries.push({ name: 'APK_DOWNLOAD/DramaNitam.apk', data: apkBytes });
      entries.push({ name: '.build-outputs/DramaNitam.apk', data: apkBytes });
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
    const preferHls = req.query.prefer === 'hls';
    const preferOriginal = req.query.prefer === 'original';

    try {
      const resolved = await resolveTeraBoxDirectStream(rawUrl.trim(), rawFid, bypassCache, preferHls, preferOriginal);
      const { _internal: _discard, ...publicPayload } = resolved as ResolvedTeraBoxPayload & { _internal?: unknown };
      void _discard;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, ...publicPayload });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid TeraBox link.';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.get('/api/gdrive/resolve', async (req: Request, res: Response) => {
    const rawUrl = req.query.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
      res.status(400).json({ ok: false, error: 'Missing or invalid query parameter: url' });
      return;
    }

    const bypassCache = req.query.fresh === '1';

    try {
      const resolved = await resolveGoogleDriveStream(rawUrl.trim(), bypassCache);
      const { _internal: _discard, ...publicPayload } = resolved;
      void _discard;
      res.setHeader('Cache-Control', 'no-store');
      res.json(publicPayload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid Google Drive link.';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.use('/api/stream', express.json({ limit: '32kb' }));

  app.post('/api/stream/prewarm', async (req: Request, res: Response) => {
    const rawUrls = Array.isArray((req.body as { urls?: unknown })?.urls)
      ? ((req.body as { urls: unknown[] }).urls)
      : [];
    const uniqueUrls: string[] = [];
    const seen = new Set<string>();
    for (const item of rawUrls) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim();
      if (!cleaned || cleaned.length > 2048 || seen.has(cleaned)) continue;
      if (!/^https?:\/\//i.test(cleaned)) continue;
      seen.add(cleaned);
      uniqueUrls.push(cleaned);
      if (uniqueUrls.length >= 12) break;
    }

    if (uniqueUrls.length === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, results: [] });
      return;
    }

    const results: Array<{
      url: string;
      ok: boolean;
      mode?: string;
      resolved?: Record<string, unknown>;
    }> = new Array(uniqueUrls.length);

    let cursor = 0;
    const workerCount = Math.min(3, uniqueUrls.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueUrls.length) {
        const idx = cursor++;
        const url = uniqueUrls[idx];
        try {
          const parsed = new URL(url);
          if (isAllowedTeraBoxHostname(parsed.hostname)) {
            const resolved = await resolveTeraBoxDirectStream(url, '', false);
            // Warm initial segments / chunk immediately for the primary links so playback starts instantly
            if (idx < 3) {
              await warmResolvedTeraBoxPayload(resolved, true);
            } else {
              void warmResolvedTeraBoxPayload(resolved, false);
            }
            const { _internal: _discard, ...publicPayload } = resolved as ResolvedTeraBoxPayload & { _internal?: unknown };
            void _discard;
            results[idx] = {
              url,
              ok: true,
              mode: resolved.mode,
              resolved: { ok: true, ...publicPayload },
            };
          } else if (isGoogleDriveUrl(url)) {
            const resolved = await resolveGoogleDriveStream(url, false);
            const { _internal: _discard, ...publicPayload } = resolved;
            void _discard;
            results[idx] = {
              url,
              ok: resolved.ok,
              mode: resolved.mode,
              resolved: publicPayload as unknown as Record<string, unknown>,
            };
          } else {
            const direct = await warmDirectStreamUrl(url);
            results[idx] = { url, ok: direct.ok, mode: direct.mode };
          }
        } catch {
          results[idx] = { url, ok: false };
        }
      }
    });

    await Promise.allSettled(workers);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, results });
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
    // Kick off segment 0 & 1 prefetch immediately when playlist is fetched
    if (entry.segmentUrls[0] && !isHlsPlaylistUrl(entry.segmentUrls[0])) {
      void prefetchSegmentIntoCache(streamId, entry, 0);
    }
    if (entry.segmentUrls[1] && !isHlsPlaylistUrl(entry.segmentUrls[1])) {
      void prefetchSegmentIntoCache(streamId, entry, 1);
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(entry.playlistText);
  });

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
      const originHeaders: Record<string, string> = entry.referer.includes('drive.google.com')
        ? { Origin: 'https://drive.google.com' }
        : {};
      let upstream = await safeFetch(targetUrl, {
        method: 'GET',
        requireTeraBoxHost: false,
        timeoutMs: 20000,
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: entry.referer,
          ...originHeaders,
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
              ...originHeaders,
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

      const rawContentType = upstreamRes.headers.get('content-type') || '';
      const contentType = rawContentType.toLowerCase();
      const contentLen = Number(upstreamRes.headers.get('content-length') || 0);
      const isNestedPlaylist =
        (contentType.includes('mpegurl') ||
          contentType.includes('text/') ||
          isHlsPlaylistUrl(targetUrl)) &&
        contentLen < 2 * 1024 * 1024;

      if (isNestedPlaylist) {
        // Read raw bytes first so binary segments that hit a header heuristic are NEVER UTF-8 corrupted
        const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
        const headAscii = rawBuf.subarray(0, 64).toString('utf8').trimStart();
        if (headAscii.startsWith('#EXTM3U')) {
          const subM3u8Text = rawBuf.toString('utf8');
          const childId = crypto.randomUUID();
          const rewrittenChild = rewriteHlsPlaylist(subM3u8Text, upstream.finalUrl, childId);
          const childEntry: CachedHlsEntry = {
            sourceUrl: entry.sourceUrl,
            fid: entry.fid,
            playlistText: rewrittenChild.playlistText,
            segmentUrls: rewrittenChild.segmentUrls,
            cookieHeader: entry.cookieHeader,
            referer: entry.referer,
            createdAt: Date.now(),
          };
          HLS_CACHE.set(childId, childEntry);
          if (childEntry.segmentUrls[0] && !isHlsPlaylistUrl(childEntry.segmentUrls[0])) {
            void prefetchSegmentIntoCache(childId, childEntry, 0);
          }
          if (childEntry.segmentUrls[1] && !isHlsPlaylistUrl(childEntry.segmentUrls[1])) {
            void prefetchSegmentIntoCache(childId, childEntry, 1);
          }
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.send(rewrittenChild.playlistText);
          return;
        }
        res.status(upstreamRes.status);
        const safeCt =
          !rawContentType || contentType.includes('application/octet-stream') || contentType.includes('binary/octet-stream')
            ? 'video/mp2t'
            : rawContentType;
        res.setHeader('Content-Type', safeCt);
        res.setHeader('Content-Length', String(rawBuf.length));
        res.setHeader('Cache-Control', 'no-store');
        res.send(rawBuf);
        return;
      }

      const isGenericOctet = !rawContentType || contentType.includes('application/octet-stream') || contentType.includes('binary/octet-stream');
      const resolvedContentType = isGenericOctet && !isHlsPlaylistUrl(targetUrl) ? 'video/mp2t' : rawContentType || 'video/mp2t';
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
    let reqStartByte = 0;
    let reqEndByte: number | null = null;
    if (typeof rawRange === 'string') {
      const m = rawRange.trim().match(/^bytes=(\d+)-(\d*)$/i);
      if (m) {
        reqStartByte = Number(m[1]);
        const endRaw = m[2];
        if (endRaw) {
          reqEndByte = Number(endRaw);
          const cappedEnd = Math.min(reqEndByte, reqStartByte + STREAM_RANGE_CHUNK_BYTES - 1);
          rangeHeader = `bytes=${reqStartByte}-${Math.max(reqStartByte, cappedEnd)}`;
        } else {
          const defaultEnd =
            entry.size > reqStartByte
              ? Math.min(entry.size - 1, reqStartByte + STREAM_RANGE_CHUNK_BYTES - 1)
              : reqStartByte + STREAM_RANGE_CHUNK_BYTES - 1;
          rangeHeader = `bytes=${reqStartByte}-${defaultEnd}`;
        }
      }
    }

    const cachedFirstChunk = STREAM_FIRST_CHUNK_CACHE.get(streamId);
    if (
      cachedFirstChunk &&
      Date.now() - cachedFirstChunk.createdAt <= SEG_PREFETCH_TTL_MS &&
      reqStartByte >= 0 &&
      reqStartByte < cachedFirstChunk.buffer.length &&
      (reqEndByte === null || reqEndByte < cachedFirstChunk.buffer.length)
    ) {
      const sliceEnd = reqEndByte !== null
        ? Math.min(reqEndByte, cachedFirstChunk.buffer.length - 1)
        : cachedFirstChunk.buffer.length - 1;
      if (sliceEnd >= reqStartByte) {
        const slice = cachedFirstChunk.buffer.subarray(reqStartByte, sliceEnd + 1);
        const total = cachedFirstChunk.totalSize > sliceEnd ? cachedFirstChunk.totalSize : entry.size;
        res.status(206);
        res.setHeader('Content-Type', cachedFirstChunk.contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', String(slice.length));
        res.setHeader('Content-Range', `bytes ${reqStartByte}-${sliceEnd}/${total > 0 ? total : '*'}`);
        res.send(slice);
        return;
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

  app.get('/api/gdrive/stream/:fileId', async (req: Request, res: Response) => {
    const fileId = req.params.fileId;
    if (typeof fileId !== 'string' || !/^[a-zA-Z0-9_-]{5,100}$/.test(fileId)) {
      res.status(400).send('Invalid Google Drive file identifier.');
      return;
    }

    const rawRange = req.headers.range;
    const requestedItag = typeof req.query.itag === 'string' ? req.query.itag.trim().toLowerCase() : '';
    const resourceKey = typeof req.query.rk === 'string' ? req.query.rk.trim() : '';
    const cacheKey = resourceKey ? `${fileId}::${resourceKey}` : fileId;
    let upstreamRes: globalThis.Response | null = null;
    let selectedTarget: GoogleDriveUpstreamEntry | undefined;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resolution = await resolveGoogleDriveAllUpstreams(fileId, attempt > 0, resourceKey);
      if (!resolution) continue;

      let target: GoogleDriveUpstreamEntry | undefined;
      if (requestedItag === 'transcoded') {
        target = resolution.transcodedTarget || resolution.defaultTarget;
      } else if (requestedItag) {
        target = resolution.targets.find((t) => t.itag.toLowerCase() === requestedItag) || resolution.defaultTarget;
      } else {
        target = resolution.defaultTarget;
      }

      if (!target) continue;

      try {
        const fetched = await safeFetch(target.upstreamUrl, {
          method: 'GET',
          requireTeraBoxHost: false,
          forwardCookies: true,
          timeoutMs: 25000,
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: 'https://drive.google.com/',
            ...(target.cookieHeader ? { Cookie: target.cookieHeader } : {}),
            ...(rawRange ? { Range: String(rawRange) } : {}),
          },
        });
        const ct = (fetched.response.headers.get('content-type') || '').toLowerCase();
        if ((fetched.response.status === 200 || fetched.response.status === 206) && isGoogleDriveVideoContentType(ct)) {
          upstreamRes = fetched.response;
          selectedTarget = target;
          break;
        }
        await fetched.response.body?.cancel().catch(() => {});
      } catch {
        // retry with fresh upstream resolution
      }
      GDRIVE_UPSTREAM_CACHE.delete(cacheKey);
    }

    if (!upstreamRes) {
      res.status(404).send('Google Drive video direct stream not available; use embed.');
      return;
    }

    res.status(upstreamRes.status);
    const passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];
    for (const h of passHeaders) {
      const v = upstreamRes.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    const rawCt = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const rawDisp = upstreamRes.headers.get('content-disposition') || '';
    const isOctet = !rawCt || rawCt.includes('application/octet-stream') || rawCt.includes('binary/octet-stream');
    if ((selectedTarget && !selectedTarget.isRaw && isOctet) || (isOctet && !isNonNativeBrowserVideoFormat(rawCt, rawDisp))) {
      res.setHeader('content-type', 'video/mp4');
    }
    if (!res.getHeader('accept-ranges')) {
      res.setHeader('accept-ranges', 'bytes');
    }
    if (!res.getHeader('content-type')) {
      res.setHeader('content-type', 'video/mp4');
    }

    try {
      if (upstreamRes.body) {
        const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream);
        req.on('close', () => {
          nodeStream.destroy();
        });
        await pipeline(nodeStream, res);
      } else {
        res.end();
      }
    } catch {
      // client disconnected
    }
  });

  // Drama View Tracking API (used for Top Trending Dramas)
  app.get('/api/dramas/views', (_req: Request, res: Response) => {
    const views: Record<string, number> = {};
    for (const [dramaId, count] of DRAMA_VIEW_COUNTS.entries()) {
      if (count > 0) views[dramaId] = count;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, views });
  });

  app.post('/api/dramas/:dramaId/view', (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId) || dramaId.startsWith('sys_')) {
      res.status(400).json({ error: 'Invalid drama ID.' });
      return;
    }
    const rawDeviceId = String(req.headers['x-device-id'] || req.query.deviceId || '').trim();
    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 64);
    const visitorKey = hashCommentDeviceId(rawDeviceId || clientIp) || 'anon';
    const dedupeKey = `${dramaId}::${visitorKey}`;
    const now = Date.now();
    const lastSeen = DRAMA_VIEW_DEDUPE.get(dedupeKey) || 0;
    const currentCount = DRAMA_VIEW_COUNTS.get(dramaId) || 0;
    if (now - lastSeen < DRAMA_VIEW_DEDUPE_MS) {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, dramaId, count: currentCount, counted: false });
      return;
    }
    DRAMA_VIEW_DEDUPE.set(dedupeKey, now);
    if (DRAMA_VIEW_DEDUPE.size > 8000) {
      const oldestKey = DRAMA_VIEW_DEDUPE.keys().next().value;
      if (oldestKey) DRAMA_VIEW_DEDUPE.delete(oldestKey);
    }
    const nextCount = Math.min(currentCount + 1, 100_000_000);
    DRAMA_VIEW_COUNTS.set(dramaId, nextCount);
    scheduleSaveDramaViews();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, dramaId, count: nextCount, counted: true });
  });

  // Drama Comments API (available to all signed-in users and guests; deletion is admin-only)
  app.use('/api/comments', express.json({ limit: '16kb' }));

  app.get('/api/admin/comments', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    const allComments: Array<ReturnType<typeof formatPublicDramaComment>> = [];
    const byDrama: Array<{ dramaId: string; count: number; latestAtMs: number }> = [];
    for (const [dramaId, list] of DRAMA_COMMENTS.entries()) {
      if (!Array.isArray(list) || list.length === 0) continue;
      let latestAtMs = 0;
      for (const c of list) {
        if (c.createdAtMs > latestAtMs) latestAtMs = c.createdAtMs;
        allComments.push(formatPublicDramaComment(c, adminUser));
      }
      byDrama.push({ dramaId, count: list.length, latestAtMs });
    }
    allComments.sort((a, b) => b.createdAtMs - a.createdAtMs);
    byDrama.sort((a, b) => b.latestAtMs - a.latestAtMs);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      total: allComments.length,
      byDrama,
      comments: allComments.slice(0, 1000),
    });
  });

  app.get('/api/admin/link-reports', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      reports: LINK_REPORTS.map((r) => ({
        id: r.id,
        dramaId: r.dramaId,
        reason: r.reason,
        episodeLabel: r.episodeLabel,
        createdAtMs: r.createdAtMs,
      })),
    });
  });

  app.delete('/api/admin/link-reports/:reportId', async (req: Request, res: Response) => {
    const reportId = String(req.params.reportId || '').trim();
    if (!VALID_COMMENT_ID_RE.test(reportId)) {
      res.status(400).json({ error: 'Invalid report ID.' });
      return;
    }
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const adminUser = await verifyFirebaseUserToken(token);
    if (!isVerifiedAdminUser(adminUser)) {
      res.status(403).json({ error: 'Admin authorization required.' });
      return;
    }
    const idx = LINK_REPORTS.findIndex((r) => r.id === reportId);
    if (idx !== -1) {
      LINK_REPORTS.splice(idx, 1);
      saveLinkReports();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, total: LINK_REPORTS.length });
  });

  app.post('/api/comments/:dramaId/report-link', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).json({ error: 'Invalid drama ID.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const rawReason = sanitizeCommentText(body.reason).slice(0, 240);
    if (rawReason && commentContainsCode(rawReason)) {
      res.status(400).json({ error: 'Code and HTML tags are not allowed.' });
      return;
    }
    const rawDeviceId = String(req.headers['x-device-id'] || body.deviceId || '').trim();
    const viewerDeviceHash = hashCommentDeviceId(rawDeviceId);
    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 64);
    const rateKey = `rpt:${dramaId}:${viewerDeviceHash || clientIp || 'anon'}`;
    const now = Date.now();
    const lastReport = LINK_REPORT_COOLDOWN.get(rateKey) || 0;
    if (now - lastReport < LINK_REPORT_COOLDOWN_MS) {
      res.status(429).json({ error: 'Link report already received. Please wait a moment before sending another.' });
      return;
    }
    LINK_REPORT_COOLDOWN.set(rateKey, now);
    if (LINK_REPORT_COOLDOWN.size > 2000) {
      const oldest = LINK_REPORT_COOLDOWN.keys().next().value;
      if (oldest) LINK_REPORT_COOLDOWN.delete(oldest);
    }
    const newReport: StoredLinkReport = {
      id: `rpt_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      dramaId,
      reason: rawReason || 'Broken or dead video link',
      episodeLabel: typeof body.episodeLabel === 'string' && body.episodeLabel.trim()
        ? sanitizeCommentAuthor(body.episodeLabel).slice(0, 40)
        : null,
      deviceHash: viewerDeviceHash,
      createdAtMs: now,
    };
    LINK_REPORTS.unshift(newReport);
    if (LINK_REPORTS.length > MAX_LINK_REPORTS) LINK_REPORTS.length = MAX_LINK_REPORTS;
    saveLinkReports();
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ ok: true, id: newReport.id });
  });

  app.get('/api/comments/:dramaId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).json({ error: 'Invalid drama ID.' });
      return;
    }
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const viewerUser = token ? await verifyFirebaseUserToken(token) : null;

    const list = DRAMA_COMMENTS.get(dramaId) || [];
    const comments = list.slice(0, 200).map((c) => formatPublicDramaComment(c, viewerUser));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, total: list.length, comments });
  });

  app.post('/api/comments/:dramaId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).json({ error: 'Invalid drama ID.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const text = sanitizeCommentText(body.text);
    if (!text) {
      res.status(400).json({ error: 'Please write a comment first.' });
      return;
    }
    if (text.length > MAX_COMMENT_TEXT_LEN) {
      res.status(400).json({ error: `Comment must be ${MAX_COMMENT_TEXT_LEN} characters or fewer.` });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const viewerUser = token ? await verifyFirebaseUserToken(token) : null;
    const rawDeviceId = String(req.headers['x-device-id'] || body.deviceId || '').trim();
    const viewerDeviceHash = hashCommentDeviceId(rawDeviceId);

    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 64);
    const rateKey = viewerUser?.uid ? `uid:${viewerUser.uid}` : `dev:${viewerDeviceHash || clientIp || 'anon'}`;
    const now = Date.now();
    const lastPostAt = COMMENT_POST_COOLDOWN.get(rateKey) || 0;
    if (now - lastPostAt < COMMENT_COOLDOWN_MS) {
      res.status(429).json({ error: 'Please wait a moment before posting another comment.' });
      return;
    }
    COMMENT_POST_COOLDOWN.set(rateKey, now);
    if (COMMENT_POST_COOLDOWN.size > 4000) {
      const oldestKey = COMMENT_POST_COOLDOWN.keys().next().value;
      if (oldestKey) COMMENT_POST_COOLDOWN.delete(oldestKey);
    }

    const isAuthorAdmin = isVerifiedAdminUser(viewerUser);
    if (commentContainsCode(text)) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Code and HTML tags are not allowed in comments.' });
      return;
    }
    if (!isAuthorAdmin && commentContainsLink(text)) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Links and URLs are not allowed in comments.' });
      return;
    }

    let authorName = sanitizeCommentAuthor(body.authorName);
    if (viewerUser) {
      const tokenDisplay = sanitizeCommentAuthor(viewerUser.displayName || '');
      const emailPrefix = sanitizeCommentAuthor((viewerUser.email || '').split('@')[0] || '');
      authorName = tokenDisplay || authorName || emailPrefix || (isAuthorAdmin ? 'Admin' : 'Viewer');
    } else if (!authorName) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Please enter your name before commenting.' });
      return;
    }

    const parsedEmail = sanitizeCommentEmail(body.authorEmail);
    if (parsedEmail.invalid) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Please enter a valid email address or leave it blank.' });
      return;
    }
    const signedInEmail = viewerUser?.email ? sanitizeCommentEmail(viewerUser.email).email : null;
    const authorEmail = parsedEmail.email || signedInEmail || null;
    const reaction = sanitizeCommentReaction(body.reaction);

    const newComment: StoredDramaComment = {
      id: `cmt_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      dramaId,
      text,
      reaction,
      authorName,
      authorEmail,
      authorUid: viewerUser ? viewerUser.uid : null,
      deviceHash: viewerUser ? null : viewerDeviceHash,
      isAdmin: isAuthorAdmin,
      isVerified: Boolean(viewerUser && viewerUser.emailVerified),
      createdAtMs: now,
    };

    const existing = DRAMA_COMMENTS.get(dramaId) || [];
    const nextList = [newComment, ...existing].slice(0, MAX_COMMENTS_PER_DRAMA);
    DRAMA_COMMENTS.set(dramaId, nextList);
    saveDramaComments();

    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ok: true,
      total: nextList.length,
      comment: formatPublicDramaComment(newComment, viewerUser),
    });
  });

  app.delete('/api/comments/:dramaId/:commentId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    const commentId = String(req.params.commentId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId) || !VALID_COMMENT_ID_RE.test(commentId)) {
      res.status(400).json({ error: 'Invalid comment reference.' });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const viewerUser = token ? await verifyFirebaseUserToken(token) : null;
    if (!isVerifiedAdminUser(viewerUser)) {
      res.status(403).json({ error: 'Only the admin can delete comments.' });
      return;
    }

    const existing = DRAMA_COMMENTS.get(dramaId);
    if (!existing || existing.length === 0) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }
    const targetIdx = existing.findIndex((c) => c.id === commentId);
    if (targetIdx === -1) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }

    const nextList = existing.filter((c) => c.id !== commentId);
    if (nextList.length > 0) {
      DRAMA_COMMENTS.set(dramaId, nextList);
    } else {
      DRAMA_COMMENTS.delete(dramaId);
    }
    saveDramaComments();

    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, total: nextList.length });
  });

  app.post('/api/comments/:dramaId/:commentId/replies', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    const commentId = String(req.params.commentId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId) || !VALID_COMMENT_ID_RE.test(commentId)) {
      res.status(400).json({ error: 'Invalid comment reference.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const text = sanitizeCommentText(body.text);
    if (!text) {
      res.status(400).json({ error: 'Please write a reply first.' });
      return;
    }
    if (text.length > MAX_COMMENT_TEXT_LEN) {
      res.status(400).json({ error: `Reply must be ${MAX_COMMENT_TEXT_LEN} characters or fewer.` });
      return;
    }

    const existing = DRAMA_COMMENTS.get(dramaId);
    const parent = existing?.find((c) => c.id === commentId);
    if (!parent) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const viewerUser = token ? await verifyFirebaseUserToken(token) : null;
    const rawDeviceId = String(req.headers['x-device-id'] || body.deviceId || '').trim();
    const viewerDeviceHash = hashCommentDeviceId(rawDeviceId);

    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 64);
    const rateKey = viewerUser?.uid ? `uid:${viewerUser.uid}` : `dev:${viewerDeviceHash || clientIp || 'anon'}`;
    const now = Date.now();
    const isAuthorAdmin = isVerifiedAdminUser(viewerUser);
    const lastPostAt = COMMENT_POST_COOLDOWN.get(rateKey) || 0;
    if (!isAuthorAdmin && now - lastPostAt < COMMENT_COOLDOWN_MS) {
      res.status(429).json({ error: 'Please wait a moment before posting another reply.' });
      return;
    }
    COMMENT_POST_COOLDOWN.set(rateKey, now);
    if (COMMENT_POST_COOLDOWN.size > 4000) {
      const oldestKey = COMMENT_POST_COOLDOWN.keys().next().value;
      if (oldestKey) COMMENT_POST_COOLDOWN.delete(oldestKey);
    }

    const currentReplies = Array.isArray(parent.replies) ? parent.replies : [];
    if (currentReplies.length >= MAX_REPLIES_PER_COMMENT) {
      res.status(400).json({ error: 'This comment has reached the maximum number of replies.' });
      return;
    }

    if (commentContainsCode(text)) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Code and HTML tags are not allowed in replies.' });
      return;
    }
    if (!isAuthorAdmin && commentContainsLink(text)) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Links and URLs are not allowed in replies.' });
      return;
    }

    let authorName = sanitizeCommentAuthor(body.authorName);
    if (viewerUser) {
      const tokenDisplay = sanitizeCommentAuthor(viewerUser.displayName || '');
      const emailPrefix = sanitizeCommentAuthor((viewerUser.email || '').split('@')[0] || '');
      authorName = tokenDisplay || authorName || emailPrefix || (isAuthorAdmin ? 'Admin' : 'Viewer');
    } else if (!authorName) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Please enter your name before replying.' });
      return;
    }

    const parsedReplyEmail = sanitizeCommentEmail(body.authorEmail);
    if (parsedReplyEmail.invalid) {
      COMMENT_POST_COOLDOWN.delete(rateKey);
      res.status(400).json({ error: 'Please enter a valid email address or leave it blank.' });
      return;
    }
    const signedInReplyEmail = viewerUser?.email ? sanitizeCommentEmail(viewerUser.email).email : null;
    const authorEmail = parsedReplyEmail.email || signedInReplyEmail || null;

    const newReply: StoredDramaReply = {
      id: `rpl_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      text,
      authorName,
      authorEmail,
      authorUid: viewerUser ? viewerUser.uid : null,
      deviceHash: viewerUser ? null : viewerDeviceHash,
      isAdmin: isAuthorAdmin,
      isVerified: Boolean(viewerUser && viewerUser.emailVerified),
      createdAtMs: now,
    };

    parent.replies = [...currentReplies, newReply];
    saveDramaComments();

    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ok: true,
      dramaId,
      commentId,
      replyCount: parent.replies.length,
      reply: formatPublicDramaReply(newReply, isAuthorAdmin),
    });
  });

  app.delete('/api/comments/:dramaId/:commentId/replies/:replyId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    const commentId = String(req.params.commentId || '').trim();
    const replyId = String(req.params.replyId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId) || !VALID_COMMENT_ID_RE.test(commentId) || !VALID_COMMENT_ID_RE.test(replyId)) {
      res.status(400).json({ error: 'Invalid reply reference.' });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const viewerUser = token ? await verifyFirebaseUserToken(token) : null;
    if (!isVerifiedAdminUser(viewerUser)) {
      res.status(403).json({ error: 'Only the admin can delete replies.' });
      return;
    }

    const existing = DRAMA_COMMENTS.get(dramaId);
    const parent = existing?.find((c) => c.id === commentId);
    if (!parent || !Array.isArray(parent.replies)) {
      res.status(404).json({ error: 'Reply not found.' });
      return;
    }
    const prevLen = parent.replies.length;
    parent.replies = parent.replies.filter((r) => r.id !== replyId);
    if (parent.replies.length === prevLen) {
      res.status(404).json({ error: 'Reply not found.' });
      return;
    }
    saveDramaComments();

    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, dramaId, commentId, replyCount: parent.replies.length });
  });

  app.get('/app-ads.txt', (_req: Request, res: Response) => {
    const prodFile = path.resolve(__dirname, 'dist', 'app-ads.txt');
    const devFile = path.resolve(__dirname, 'public', 'app-ads.txt');
    const targetFile = IS_PROD && fs.existsSync(prodFile) ? prodFile : devFile;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    if (fs.existsSync(targetFile)) {
      res.sendFile(targetFile);
      return;
    }
    res.send('google.com, pub-6275919187801292, DIRECT, f08c47fec0942fa0\n');
  });

  app.use('/api/catalog', express.json({ limit: '4mb' }));

  app.get('/api/catalog', async (req: Request, res: Response) => {
    const now = Date.now();
    const isEmpty = CATALOG_CACHE.dramas.length === 0;
    const isStale = now - CATALOG_CACHE.updatedAtMs >= CATALOG_REFRESH_INTERVAL_MS;
    if (isEmpty && now >= catalogQuotaCooldownUntilMs) {
      await refreshCatalogCacheFromFirestore(false);
    } else if (isStale && now >= catalogQuotaCooldownUntilMs) {
      void refreshCatalogCacheFromFirestore(false);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      updatedAtMs: CATALOG_CACHE.updatedAtMs,
      quotaLimited: Date.now() < catalogQuotaCooldownUntilMs,
      dramas: CATALOG_CACHE.dramas,
      episodes: CATALOG_CACHE.episodes,
      adSlots: CATALOG_CACHE.adSlots,
    });
  });

  app.get('/api/catalog/drama/:dramaId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).json({ ok: false, error: 'Invalid dramaId.' });
      return;
    }
    let drama = CATALOG_CACHE.dramas.find((d) => d.id === dramaId) || null;
    let episodes = CATALOG_CACHE.episodes.filter((e) => e.dramaId === dramaId);
    if (!drama && Date.now() >= catalogQuotaCooldownUntilMs) {
      try {
        const resp = await fetch(
          `https://firestore.googleapis.com/v1/projects/dramanitam-92097/databases/(default)/documents/dramas/${encodeURIComponent(dramaId)}`,
          { signal: AbortSignal.timeout(2500) }
        );
        if (resp.status === 429) {
          catalogQuotaCooldownUntilMs = Date.now() + CATALOG_QUOTA_BACKOFF_MS;
        } else if (resp.ok) {
          const decoded = decodeFirestoreRestDoc(await resp.json());
          if (decoded) {
            drama = decoded;
          }
        }
      } catch {
        // Ignore single fetch failure
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    if (!drama) {
      res.status(404).json({ ok: false, error: 'Drama not found in catalog cache.' });
      return;
    }
    res.json({ ok: true, drama, episodes });
  });

  app.post('/api/catalog/sync', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '').trim();
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = await verifyFirebaseUserToken(idToken);
    if (!verified || verified.email.toLowerCase() !== ADMIN_EMAIL.toLowerCase() || !verified.emailVerified) {
      res.status(403).json({ ok: false, error: 'Admin verification required.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const dramas = Array.isArray(body.dramas)
      ? body.dramas.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && typeof (d as { id?: unknown }).id === 'string')).slice(0, 500)
      : null;
    const episodes = Array.isArray(body.episodes)
      ? body.episodes.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string')).slice(0, 2000)
      : null;
    const adSlots = body.adSlots && typeof body.adSlots === 'object' && !Array.isArray(body.adSlots)
      ? (body.adSlots as Record<string, Record<string, unknown>>)
      : null;

    if (dramas && dramas.length > 0) {
      CATALOG_CACHE = {
        updatedAtMs: Date.now(),
        dramas,
        episodes: episodes || CATALOG_CACHE.episodes,
        adSlots: adSlots || CATALOG_CACHE.adSlots,
      };
      syncShareTitlesFromCatalogCache();
      saveCatalogCache();
      res.json({ ok: true, updatedAtMs: CATALOG_CACHE.updatedAtMs, count: dramas.length });
      return;
    }
    const refreshed = await refreshCatalogCacheFromFirestore(true);
    res.json({ ok: refreshed, updatedAtMs: CATALOG_CACHE.updatedAtMs, count: CATALOG_CACHE.dramas.length });
  });

  app.use('/api/share', express.json({ limit: '16kb' }));
  const SHARE_CREATE_RL = new Map<string, { count: number; resetAt: number }>();

  app.post('/api/share/create', (req: Request, res: Response) => {
    const ipKey = hashClientIpForShare(req);
    const now = Date.now();
    const bucket = SHARE_CREATE_RL.get(ipKey);
    if (bucket && bucket.resetAt > now) {
      if (bucket.count >= 60) {
        res.status(429).json({ ok: false, error: 'Too many requests.' });
        return;
      }
      bucket.count += 1;
    } else {
      SHARE_CREATE_RL.set(ipKey, { count: 1, resetAt: now + 60_000 });
      if (SHARE_CREATE_RL.size > 1000) {
        for (const [k, v] of SHARE_CREATE_RL.entries()) {
          if (v.resetAt <= now) SHARE_CREATE_RL.delete(k);
        }
      }
    }

    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const dramaId = String(body.dramaId || '').trim();
    const episodeId = String(body.episodeId || '').trim();
    const title = String(body.title || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).json({ ok: false, error: 'Invalid dramaId.' });
      return;
    }
    if (episodeId && !VALID_DRAMA_ID_RE.test(episodeId)) {
      res.status(400).json({ ok: false, error: 'Invalid episodeId.' });
      return;
    }
    const record = createOrGetShortShareLink(dramaId, episodeId, title);
    const appOrigin = resolvePublicAppOrigin(req);
    res.json({
      ok: true,
      code: record.code,
      shortUrl: `${appOrigin}/s/${record.code}`,
    });
  });

  app.get('/api/share/resolve/:codeOrId', (req: Request, res: Response) => {
    const codeOrId = String(req.params.codeOrId || '').trim();
    const rawEp = typeof req.query.ep === 'string' ? req.query.ep.trim() : '';
    const resolved = resolveShareTarget(codeOrId, rawEp);
    if (!resolved) {
      res.status(404).json({ ok: false, error: 'Share link not found.' });
      return;
    }
    res.json({
      ok: true,
      code: resolved.code,
      dramaId: resolved.dramaId,
      episodeId: resolved.episodeId,
      title: resolved.title,
    });
  });

  app.post('/api/share/pending-install', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const code = String(body.code || '').trim();
    const dramaId = String(body.dramaId || '').trim();
    const episodeId = String(body.episodeId || '').trim();
    const resolved = code ? resolveShareTarget(code, episodeId) : null;
    if (resolved) {
      recordPendingInstallShare(req, resolved);
      res.json({ ok: true });
      return;
    }
    if (dramaId && VALID_DRAMA_ID_RE.test(dramaId)) {
      recordPendingInstallShare(req, { dramaId, episodeId });
      res.json({ ok: true });
      return;
    }
    res.status(400).json({ ok: false });
  });

  app.get('/api/share/claim-pending', (req: Request, res: Response) => {
    prunePendingInstallShares();
    const key = hashClientIpForShare(req);
    const pending = PENDING_INSTALL_SHARES.get(key);
    res.setHeader('Cache-Control', 'no-store');
    if (!pending || pending.expiresAt <= Date.now()) {
      res.json({ ok: true, target: null });
      return;
    }
    PENDING_INSTALL_SHARES.delete(key);
    savePendingInstallShares();
    res.json({
      ok: true,
      target: {
        code: pending.code,
        dramaId: pending.dramaId,
        episodeId: pending.episodeId || null,
      },
    });
  });

  const renderSmartSharePage = (req: Request, res: Response, target: ShareLinkRecord) => {
    const { code, dramaId, episodeId: epId } = target;
    const rawTitle = typeof req.query.t === 'string' ? req.query.t.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100) : '';
    const displayTitle = target.title || rawTitle || DRAMA_TITLE_BY_ID.get(dramaId) || 'DramaNitam Release';
    const appOrigin = resolvePublicAppOrigin(req);
    const canonicalPath = code ? `/s/${encodeURIComponent(code)}` : `/s/${encodeURIComponent(dramaId)}${epId ? `?ep=${encodeURIComponent(epId)}` : ''}`;
    const shareUrl = `${appOrigin}${canonicalPath}`;
    const alreadyTriedAutoOpen = req.query.tried === '1';
    const apkParams = new URLSearchParams();
    apkParams.set('v', '4');
    if (code) {
      apkParams.set('s', code);
    } else {
      apkParams.set('drama', dramaId);
      if (epId) apkParams.set('ep', epId);
    }
    const apkUrl = `${appOrigin}/api/android/DramaNitam.apk?${apkParams.toString()}`;
    const webPostParams = new URLSearchParams();
    webPostParams.set('drama', dramaId);
    if (epId) webPostParams.set('ep', epId);
    if (code) webPostParams.set('s', code);
    webPostParams.set('share', '1');
    const webPostPath = `/?${webPostParams.toString()}`;
    const webPostUrl = `${appOrigin}${webPostPath}`;
    // Use a same-document hash fallback so Chrome Custom Tabs never stalls on a second network reload over slow connections.
    const fallbackLandingUrl = `${shareUrl}#install`;
    const deepParams = new URLSearchParams();
    deepParams.set('drama', dramaId);
    if (epId) deepParams.set('ep', epId);
    if (code) deepParams.set('s', code);
    const appSchemeUrl = `dramanitam://open?${deepParams.toString()}`;
    const intentUrl = `intent://open?${deepParams.toString()}#Intent;scheme=dramanitam;package=com.dramanitam.app;S.browser_fallback_url=${encodeURIComponent(fallbackLandingUrl)};end`;
    const openPostIntentUrl = `intent://open?${deepParams.toString()}#Intent;scheme=dramanitam;package=com.dramanitam.app;S.browser_fallback_url=${encodeURIComponent(webPostUrl)};end`;
    const ogImage = `${appOrigin}/pwa-512x512.png?v=2`;

    const escHtml = (value: string) =>
      String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const safeTitle = escHtml(displayTitle);
    const safeDesc = escHtml(`Watch ${displayTitle} on DramaNitam. Install the app or open directly in DramaNitam.`);
    const safeShareUrl = escHtml(shareUrl);
    const safeOgImage = escHtml(ogImage);
    const safeApkUrl = escHtml(apkUrl);
    const safeWebPostPath = escHtml(webPostPath);
    const safeAppSchemeUrl = escHtml(appSchemeUrl);

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>${safeTitle} — DramaNitam</title>
  <meta name="description" content="${safeDesc}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${safeTitle} — DramaNitam" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:url" content="${safeShareUrl}" />
  <meta property="og:image" content="${safeOgImage}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle} — DramaNitam" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeOgImage}" />
  <meta name="theme-color" content="#09090d" />
  <style>
    :root {
      color-scheme: dark;
      --bg: #09090d;
      --surface: #12121a;
      --elevated: #1a1a26;
      --border: rgba(255,255,255,0.1);
      --text: #f8fafc;
      --muted: #94a3b8;
      --grad: linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background:
        radial-gradient(circle at top center, rgba(236,72,153,0.18), transparent 46%),
        radial-gradient(circle at bottom right, rgba(139,92,246,0.14), transparent 45%),
        var(--bg);
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px 16px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 28px 22px;
      box-shadow: 0 24px 60px rgba(0,0,0,0.48);
      text-align: center;
    }
    .logo {
      width: 56px;
      height: 56px;
      border-radius: 16px;
      object-fit: cover;
      border: 1px solid var(--border);
      margin-bottom: 14px;
    }
    h1 {
      font-size: 1.32rem;
      font-weight: 800;
      line-height: 1.25;
      margin-bottom: 8px;
      word-break: break-word;
    }
    .sub {
      font-size: 0.9rem;
      line-height: 1.5;
      color: var(--muted);
      margin-bottom: 20px;
    }
    .spinner {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: 3px solid rgba(255,255,255,0.16);
      border-top-color: #ec4899;
      margin: 14px auto 0;
      animation: dnSpin 0.8s linear infinite;
    }
    @keyframes dnSpin { to { transform: rotate(360deg); } }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      border-radius: 14px;
      font-size: 0.94rem;
      font-weight: 700;
      text-decoration: none;
    }
    .btn-primary {
      background: var(--grad);
      color: #fff;
      box-shadow: 0 10px 24px rgba(236,72,153,0.28);
    }
    .btn-secondary {
      background: var(--elevated);
      color: var(--text);
      border: 1px solid var(--border);
    }
    .text-link {
      display: inline-block;
      margin-top: 14px;
      color: #f9a8d4;
      font-size: 0.85rem;
      font-weight: 600;
      text-decoration: none;
    }
    .hint {
      margin-top: 12px;
      font-size: 0.78rem;
      line-height: 1.45;
      color: var(--muted);
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <main class="card">
    <img class="logo" src="/pwa-192x192.png?v=2" alt="DramaNitam" />
    <h1>${safeTitle}</h1>

    <section id="opening-state" class="${alreadyTriedAutoOpen ? 'hidden' : ''}">
      <p class="sub" style="margin-bottom:6px;">Opening this post in DramaNitam...</p>
      <div class="spinner" aria-hidden="true"></div>
    </section>

    <section id="install-state" class="${alreadyTriedAutoOpen ? '' : 'hidden'}">
      <p class="sub">Install the DramaNitam app to watch this post directly inside the app — or open it below.</p>
      <div class="actions">
        <a class="btn btn-primary" id="install-apk-btn" href="${safeApkUrl}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>
          Install DramaNitam App
        </a>
        <a class="btn btn-secondary" id="open-web-btn" href="${safeWebPostPath}">
          Open This Post Now →
        </a>
      </div>
      <a class="text-link" id="open-app-btn" href="${safeAppSchemeUrl}">Already installed? Open App</a>
      <p class="hint" id="status-hint"></p>
    </section>
  </main>
  <script>
    (function () {
      var payload = ${JSON.stringify({ code, dramaId, episodeId: epId }).replace(/</g, '\\u003c')};
      var intentUrl = ${JSON.stringify(intentUrl).replace(/</g, '\\u003c')};
      var openPostIntentUrl = ${JSON.stringify(openPostIntentUrl).replace(/</g, '\\u003c')};
      var webPostPath = ${JSON.stringify(webPostPath).replace(/</g, '\\u003c')};
      var alreadyTried = ${JSON.stringify(alreadyTriedAutoOpen)};
      try {
        localStorage.setItem('dramanitam_pending_share_post_v1', JSON.stringify({
          code: payload.code || '',
          dramaId: payload.dramaId,
          episodeId: payload.episodeId || '',
          ts: Date.now()
        }));
      } catch (e) {}
      try {
        var cookieVal = encodeURIComponent(payload.code || (payload.dramaId + (payload.episodeId ? ':' + payload.episodeId : '')));
        document.cookie = 'dn_pending_share=' + cookieVal + '; path=/; max-age=86400; SameSite=Lax';
      } catch (e) {}

      var openingEl = document.getElementById('opening-state');
      var installEl = document.getElementById('install-state');
      var installBtn = document.getElementById('install-apk-btn');
      var statusHint = document.getElementById('status-hint');
      var fallbackTimer = null;

      function showInstallView(hintText) {
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        if (openingEl) openingEl.classList.add('hidden');
        if (installEl) installEl.classList.remove('hidden');
        if (statusHint && hintText) statusHint.textContent = hintText;
      }

      if (installBtn) {
        installBtn.addEventListener('click', function () {
          try {
            fetch('/api/share/pending-install', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
              keepalive: true
            }).catch(function () {});
          } catch (e) {}
          if (statusHint) {
            statusHint.textContent = 'Downloading DramaNitam. Once installed, open the app and this post will open automatically.';
          }
        });
      }

      var ua = navigator.userAgent || '';
      var isAndroid = /Android/i.test(ua);
      var isDramaNitamApp = /DramaNitam/i.test(ua);
      var isInAppWebView = isDramaNitamApp || ua.indexOf('; wv)') !== -1;
      var openAppBtn = document.getElementById('open-app-btn');
      var openWebBtn = document.getElementById('open-web-btn');
      if (isAndroid && openAppBtn) {
        openAppBtn.setAttribute('href', intentUrl);
      }
      if (isAndroid && openWebBtn) {
        openWebBtn.setAttribute('href', openPostIntentUrl);
      }

      if (isInAppWebView) {
        window.location.replace(webPostPath);
        return;
      }

      if (window.location.hash === '#install') {
        showInstallView('Install DramaNitam App above, or tap Open This Post Now.');
        return;
      }

      window.addEventListener('hashchange', function () {
        if (window.location.hash === '#install') {
          showInstallView('Install DramaNitam App above, or tap Open This Post Now.');
        }
      });

      if (!isAndroid) {
        showInstallView('');
        return;
      }

      if (alreadyTried) {
        showInstallView('Install DramaNitam App above, or tap Open This Post Now.');
        return;
      }

      fallbackTimer = setTimeout(function () {
        if (!document.hidden) {
          showInstallView('Install DramaNitam App above, or tap Open This Post Now.');
        }
      }, 950);
      window.addEventListener('pagehide', function () {
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      });
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
        } else if (openingEl && !openingEl.classList.contains('hidden')) {
          setTimeout(function () {
            if (!document.hidden && openingEl && !openingEl.classList.contains('hidden')) {
              showInstallView('Install DramaNitam App above, or tap Open This Post Now.');
            }
          }, 220);
        }
      });

      try {
        window.location.href = intentUrl;
      } catch (e) {
        showInstallView('');
      }
    })();
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(html);
  };

  app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
    const rawCert = (process.env.ANDROID_CERT_SHA256 || '').trim();
    const fingerprints = rawCert
      ? rawCert.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
      : ['60:0C:2B:9E:72:04:8F:DB:B3:B2:8C:89:3F:28:1B:D3:DA:BD:1D:42:CF:46:6E:35:92:7E:7F:97:C3:40:D6:63'];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.dramanitam.app',
          sha256_cert_fingerprints: fingerprints,
        },
      },
    ]);
  });

  app.get('/s/:codeOrId', async (req: Request, res: Response) => {
    const codeOrId = String(req.params.codeOrId || '').trim();
    const rawEp = typeof req.query.ep === 'string' ? req.query.ep.trim() : '';
    const resolved = resolveShareTarget(codeOrId, rawEp);
    if (!resolved) {
      res.redirect(302, '/');
      return;
    }
    if (!resolved.title && !(typeof req.query.t === 'string' && req.query.t.trim())) {
      const fetchedTitle = await fetchDramaTitleFromFirestoreIfNeeded(resolved.dramaId);
      if (fetchedTitle) {
        resolved.title = fetchedTitle;
      }
    }
    renderSmartSharePage(req, res, resolved);
  });

  app.get('/share/:dramaId', async (req: Request, res: Response) => {
    const dramaId = String(req.params.dramaId || '').trim();
    if (!VALID_DRAMA_ID_RE.test(dramaId)) {
      res.status(400).setHeader('Content-Type', 'text/plain; charset=utf-8').send('Invalid share link.');
      return;
    }
    const rawEp = typeof req.query.ep === 'string' ? req.query.ep.trim() : '';
    const epId = rawEp && VALID_DRAMA_ID_RE.test(rawEp) ? rawEp : '';
    const target = resolveShareTarget(dramaId, epId) || { code: '', dramaId, episodeId: epId, title: '', createdAt: 0 };
    if (!target.title && !(typeof req.query.t === 'string' && req.query.t.trim())) {
      const fetchedTitle = await fetchDramaTitleFromFirestoreIfNeeded(target.dramaId);
      if (fetchedTitle) {
        target.title = fetchedTitle;
      }
    }
    renderSmartSharePage(req, res, target);
  });

  const gzipShellCache = new Map<string, { mtimeMs: number; raw: Buffer; gz: Buffer }>();
  const sendMaybeGzippedFile = (
    req: Request,
    res: Response,
    filePath: string,
    contentType: string,
    cacheControl: string
  ): boolean => {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return false;
      let entry = gzipShellCache.get(filePath);
      if (!entry || entry.mtimeMs !== stat.mtimeMs) {
        const raw = fs.readFileSync(filePath);
        const gz = zlib.gzipSync(raw, { level: 6 });
        entry = { mtimeMs: stat.mtimeMs, raw, gz };
        gzipShellCache.set(filePath, entry);
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', cacheControl);
      res.setHeader('Vary', 'Accept-Encoding');
      const acceptEnc = String(req.headers['accept-encoding'] || '');
      if (/\bgzip\b/i.test(acceptEnc)) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(entry.gz.length));
        res.status(200).end(entry.gz);
      } else {
        res.setHeader('Content-Length', String(entry.raw.length));
        res.status(200).end(entry.raw);
      }
      return true;
    } catch {
      return false;
    }
  };

  if (!IS_PROD) {
    const publicDir = path.resolve(__dirname, 'public');
    app.get('/sw.js', (req: Request, res: Response, next) => {
      if (sendMaybeGzippedFile(req, res, path.join(publicDir, 'sw.js'), 'application/javascript; charset=utf-8', 'no-cache, no-store, must-revalidate')) {
        return;
      }
      next();
    });
    app.get('/ad-frame.html', (req: Request, res: Response, next) => {
      if (sendMaybeGzippedFile(req, res, path.join(publicDir, 'ad-frame.html'), 'text/html; charset=utf-8', 'no-cache, no-store, must-revalidate')) {
        return;
      }
      next();
    });
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const prodShellFiles = new Map<string, string>([
      ['/sw.js', 'application/javascript; charset=utf-8'],
      ['/ad-frame.html', 'text/html; charset=utf-8'],
      ['/index.html', 'text/html; charset=utf-8'],
      ['/app-ads.txt', 'text/plain; charset=utf-8'],
      ['/manifest.json', 'application/manifest+json; charset=utf-8'],
      ['/manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
      ['/icon.svg', 'image/svg+xml; charset=utf-8'],
    ]);
    app.get('/assets/*', (req: Request, res: Response, next) => {
      if (!/\.(js|mjs|css|svg)$/i.test(req.path)) return next();
      const rel = req.path.replace(/^\/+/, '');
      const targetFile = path.resolve(distDir, rel);
      if (!targetFile.startsWith(path.join(distDir, 'assets') + path.sep)) return next();
      const contentType = req.path.toLowerCase().endsWith('.css')
        ? 'text/css; charset=utf-8'
        : req.path.toLowerCase().endsWith('.svg')
          ? 'image/svg+xml; charset=utf-8'
          : 'application/javascript; charset=utf-8';
      if (sendMaybeGzippedFile(req, res, targetFile, contentType, 'public, max-age=31536000, immutable')) {
        return;
      }
      next();
    });
    app.get(Array.from(prodShellFiles.keys()), (req: Request, res: Response, next) => {
      const contentType = prodShellFiles.get(req.path);
      if (!contentType) return next();
      const targetFile = path.join(distDir, req.path.replace(/^\/+/, ''));
      const cacheControl = req.path === '/manifest.json' || req.path === '/manifest.webmanifest' || req.path === '/icon.svg'
        ? 'public, max-age=86400'
        : 'no-cache, no-store, must-revalidate';
      if (sendMaybeGzippedFile(req, res, targetFile, contentType, cacheControl)) {
        return;
      }
      next();
    });
    app.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('sw.js') ||
          filePath.endsWith('index.html') ||
          filePath.endsWith('ad-frame.html') ||
          filePath.endsWith('app-ads.txt')
        ) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
      },
    }));
    app.get('*', (req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (sendMaybeGzippedFile(req, res, indexFile, 'text/html; charset=utf-8', 'no-cache, no-store, must-revalidate')) {
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(indexFile);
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
