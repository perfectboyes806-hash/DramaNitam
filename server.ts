import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

const API_HOST_CANDIDATES = ['dm.terabox.com', 'www.terabox.com', 'www.1024terabox.com'];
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

const STREAM_CACHE = new Map<string, CachedStreamEntry>();
const HLS_CACHE = new Map<string, CachedHlsEntry>();
const STREAM_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 200;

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

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Unable to resolve target hostname.');
  }
  for (const rec of records) {
    if (isPrivateOrLoopbackIp(rec.address)) {
      throw new Error('Target host resolves to a non-public IP address.');
    }
  }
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

function rewriteHlsPlaylist(rawM3u8: string, baseUrl: string, streamId: string): { playlistText: string; segmentUrls: string[] } {
  const segmentUrls: string[] = [];
  const base = new URL(baseUrl);
  const lines = rawM3u8.split(/\r?\n/);
  const rewrittenLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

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

async function resolveTeraBoxDirectStream(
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

  const deadlineAt = Date.now() + 14000;

  // Step 1: Fetch original URL (follows mirror redirects e.g. teraboxlink.com -> www.terabox.com)
  try {
    const initFetch = await safeFetch(validatedInput.toString(), {
      method: 'GET',
      requireTeraBoxHost: true,
      timeoutMs: 5000,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });
    const initHtml = await initFetch.response.text();
    const fetchedHost = new URL(initFetch.finalUrl).hostname.toLowerCase();
    const mergedForHost = mergeCookieStrings(baseCookie, initFetch.setCookies);
    hostCookies.set(fetchedHost, mergedForHost);
    cookieHeader = mergeCookieStrings(cookieHeader, initFetch.setCookies);
    pageFinalUrl = initFetch.finalUrl;

    try {
      const redirectedKey = extractTeraBoxKey(new URL(initFetch.finalUrl));
      if (redirectedKey) keyInfo = redirectedKey;
    } catch {
      // keep initial keyInfo
    }

    jsToken = extractJsTokenFromHtml(initHtml) || '';
    pcfToken = extractPcfTokenFromHtml(initHtml);
    dpLogId = extractLogIdFromHtml(initHtml);
  } catch {
    // continue to canonical share hosts
  }

  const { shortUrl, rawKey, embedSurl, canonicalHost, pwd } = keyInfo;
  const targetFid = (explicitFid || keyInfo.targetFid || '').replace(/[^0-9]/g, '');
  const altHost = canonicalHost === 'www.1024terabox.com' ? 'www.terabox.com' : 'www.1024terabox.com';
  const shareUrl = `https://${canonicalHost}/s/${shortUrl}`;
  const defaultEmbeds = buildEmbedUrls(canonicalHost, altHost, embedSurl, pwd);

  // Step 2: Ensure we always have browserid cookie + jsToken + pcftoken per host
  if (!jsToken || !pcfToken || !getCookieValue(cookieHeader, 'browserid')) {
    for (const tokenPage of [
      `https://www.terabox.com/sharing/embed?surl=${encodeURIComponent(embedSurl)}`,
      `https://www.1024terabox.com/sharing/embed?surl=${encodeURIComponent(embedSurl)}`,
    ]) {
      if (Date.now() > deadlineAt) break;
      try {
        const pf = await safeFetch(tokenPage, {
          method: 'GET',
          requireTeraBoxHost: true,
          timeoutMs: 4500,
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            ...(baseCookie ? { Cookie: baseCookie } : {}),
          },
        });
        const html = await pf.response.text();
        const pfHost = new URL(pf.finalUrl).hostname.toLowerCase();
        const hostJar = mergeCookieStrings(hostCookies.get(pfHost), baseCookie, pf.setCookies);
        hostCookies.set(pfHost, hostJar);
        cookieHeader = mergeCookieStrings(cookieHeader, pf.setCookies);
        pageFinalUrl = pf.finalUrl;
        jsToken = extractJsTokenFromHtml(html) || jsToken;
        pcfToken = extractPcfTokenFromHtml(html) || pcfToken;
        dpLogId = extractLogIdFromHtml(html) || dpLogId;
        if (jsToken && pcfToken && getCookieValue(hostJar, 'browserid')) break;
      } catch {
        // try next host
      }
    }
  }

  if (pwd && Date.now() < deadlineAt) {
    for (const vHost of ['dm.terabox.com', canonicalHost]) {
      try {
        const activeJar = hostCookies.get(vHost) || cookieHeader;
        const verifyUrl = `https://${vHost}/share/verify?surl=${encodeURIComponent(embedSurl)}&app_id=250528&web=1&channel=dubox&clienttype=0&jsToken=${encodeURIComponent(jsToken)}&pcftoken=${encodeURIComponent(pcfToken)}`;
        const verifyRes = await safeFetch(verifyUrl, {
          method: 'POST',
          requireTeraBoxHost: true,
          timeoutMs: 4500,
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
      } catch {
        // ignore and continue
      }
    }
  }

  const hostsToTry = Array.from(new Set(['dm.terabox.com', canonicalHost, ...API_HOST_CANDIDATES]));
  const shortKeysToTry = rawKey !== shortUrl ? [shortUrl, rawKey] : [shortUrl];

  let discoveredEmbeds = defaultEmbeds;
  let discoveredTitle = 'TeraBox Video';
  let discoveredFiles: TeraBoxVideoFileItem[] = [];
  let discoveredActiveFid = targetFid;

  for (const host of hostsToTry) {
    if (Date.now() > deadlineAt) break;
    const hostCookie =
      host === 'dm.terabox.com'
        ? hostCookies.get('www.terabox.com') || cookieHeader
        : hostCookies.get(host) || cookieHeader;

    for (const activeShortKey of shortKeysToTry) {
      if (Date.now() > deadlineAt) break;
      try {
        const commonParams =
          `app_id=250528&web=1&channel=dubox&clienttype=0` +
          `&dp-logid=${encodeURIComponent(dpLogId)}` +
          `&jsToken=${encodeURIComponent(jsToken)}` +
          `&pcftoken=${encodeURIComponent(pcfToken)}` +
          `&shorturl=${encodeURIComponent(activeShortKey)}&root=1`;

        const listUrl = `https://${host}/share/list?${commonParams}&page=1&num=100&order=name`;
        const infoUrl = `https://${host}/api/shorturlinfo?${commonParams}`;

        let shareId = '';
        let uk = '';
        let infoSign = '';
        let infoTimestamp = '';
        let foundItems: ShareFileCandidate[] = [];
        let gotVerifyChallenge = false;
        let shareNotFound = false;

        for (const apiUrl of [listUrl, infoUrl]) {
          if (Date.now() > deadlineAt) break;
          const apiRes = await safeFetch(apiUrl, {
            method: 'GET',
            requireTeraBoxHost: true,
            timeoutMs: 4500,
            headers: {
              'User-Agent': BROWSER_UA,
              Accept: 'application/json, text/plain, */*',
              Referer: `https://${host === 'dm.terabox.com' ? 'www.terabox.com' : host}/`,
              ...(hostCookie ? { Cookie: hostCookie } : {}),
            },
          });

          const text = await apiRes.response.text();
          let data: Record<string, unknown> | null = null;
          try {
            data = JSON.parse(text) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (data && Number(data.errno) === 0) {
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
          } else if (data && Number(data.errno) === 400141) {
            gotVerifyChallenge = true;
          } else if (data && (Number(data.errno) === 105 || Number(data.errno) === -9)) {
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
          for (const dirItem of pendingDirs) {
            if (!dirItem.path || Date.now() > deadlineAt) break;
            try {
              const dirUrl =
                `https://${host}/share/list?app_id=250528&web=1&channel=dubox&clienttype=0` +
                `&dp-logid=${encodeURIComponent(dpLogId)}` +
                `&jsToken=${encodeURIComponent(jsToken)}` +
                `&pcftoken=${encodeURIComponent(pcfToken)}` +
                `&shorturl=${encodeURIComponent(activeShortKey)}` +
                `&dir=${encodeURIComponent(dirItem.path)}&root=0&page=1&num=100`;
              const dirRes = await safeFetch(dirUrl, {
                method: 'GET',
                requireTeraBoxHost: true,
                timeoutMs: 4500,
                headers: {
                  'User-Agent': BROWSER_UA,
                  Accept: 'application/json, text/plain, */*',
                  Referer: pageFinalUrl,
                  ...(hostCookie ? { Cookie: hostCookie } : {}),
                },
              });
              const dirText = await dirRes.response.text();
              const dirJson = JSON.parse(dirText) as Record<string, unknown>;
              if (Number(dirJson.errno) === 0 && Array.isArray(dirJson.list)) {
                const subItems = mapApiFileList(dirJson.list as Array<Record<string, unknown>>);
                allCollectedItems.push(...subItems);
                for (const sub of subItems) {
                  if (sub.isDir && sub.path && nextDirs.length < 5) {
                    nextDirs.push(sub);
                  }
                }
              }
            } catch {
              // ignore subfolder failure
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

        // Strategy A1: Direct dlink (full original file, no duration cap)
        // Strategy A2: Fetch dlink via POST /share/download if not present directly
        let dlinkCandidate = candidate?.dlink || '';
        if (!dlinkCandidate && candidate?.fsId && shareId && uk && infoSign && infoTimestamp && Date.now() < deadlineAt) {
          for (const dlHost of [host, 'dm.terabox.com', 'www.1024terabox.com']) {
            if (Date.now() > deadlineAt) break;
            try {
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
                timeoutMs: 4500,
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
                dlinkCandidate = dlJson.dlink;
                break;
              }
            } catch {
              // try next download host
            }
          }
        }

        if (candidate && dlinkCandidate && Date.now() < deadlineAt) {
          for (const probeRange of ['bytes=0-1023', undefined]) {
            try {
              const probe = await safeFetch(dlinkCandidate, {
                method: 'GET',
                requireTeraBoxHost: false,
                timeoutMs: 6000,
                headers: {
                  'User-Agent': BROWSER_UA,
                  Referer: `https://${host === 'dm.terabox.com' ? 'www.terabox.com' : host}/`,
                  ...(probeRange ? { Range: probeRange } : {}),
                  ...(hostCookie ? { Cookie: hostCookie } : {}),
                },
              });
              const ct = (probe.response.headers.get('content-type') || '').toLowerCase();
              await probe.response.body?.cancel().catch(() => {});

              if ((probe.response.status === 200 || probe.response.status === 206) && !ct.includes('text/html')) {
                pruneCaches();
                const streamId = crypto.randomUUID();
                STREAM_CACHE.set(streamId, {
                  sourceUrl: rawUrl,
                  fid: candidate.fsId || targetFid,
                  targetUrl: probe.finalUrl,
                  cookieHeader: hostCookie,
                  referer: `https://${host === 'dm.terabox.com' ? 'www.terabox.com' : host}/`,
                  filename: candidate.filename,
                  mimeType: guessMimeType(candidate.filename, ct),
                  size: candidate.size,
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

        // Strategy B: Full-duration HLS streams via /share/extstreaming.m3u8 and /share/streaming (never request _PRVW)
        if (candidate?.fsId && shareId && uk && Date.now() < deadlineAt) {
          const tsNow = Math.floor(Date.now() / 1000);
          const streamHosts = Array.from(new Set(['www.terabox.com', 'www.1024terabox.com', host, 'dm.terabox.com']));
          const profiles: Array<{ endpointPath: string; clientType: number; quality: string }> = [
            { endpointPath: '/share/extstreaming.m3u8', clientType: 0, quality: 'M3U8_AUTO_720' },
            { endpointPath: '/share/extstreaming.m3u8', clientType: 0, quality: 'M3U8_AUTO_480' },
            { endpointPath: '/share/extstreaming.m3u8', clientType: 0, quality: 'M3U8_AUTO_360' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_720' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_480' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_AUTO_360' },
            { endpointPath: '/share/streaming', clientType: 0, quality: 'M3U8_FLV_264_480' },
          ];

          for (const streamHost of streamHosts) {
            if (Date.now() > deadlineAt) break;
            const streamCookie =
              streamHost === 'dm.terabox.com'
                ? hostCookies.get('www.terabox.com') || cookieHeader
                : hostCookies.get(streamHost) || cookieHeader;
            const streamBrowserId = getCookieValue(streamCookie, 'browserid');

            for (const prof of profiles) {
              if (Date.now() > deadlineAt) break;
              try {
                const hlsSign = computeTeraBoxStreamSign(prof.clientType, 'dubox', streamBrowserId, tsNow);
                const hlsEndpoint =
                  `https://${streamHost}${prof.endpointPath}?uk=${encodeURIComponent(uk)}` +
                  `&shareid=${encodeURIComponent(shareId)}` +
                  `&type=${prof.quality}` +
                  `&fid=${encodeURIComponent(candidate.fsId)}` +
                  `&sign=${encodeURIComponent(hlsSign)}` +
                  `&timestamp=${tsNow}` +
                  `&jsToken=${encodeURIComponent(jsToken)}` +
                  `&pcftoken=${encodeURIComponent(pcfToken)}` +
                  `&dp-logid=${encodeURIComponent(dpLogId)}` +
                  `&esl=1&isplayer=1&ehps=1&clienttype=${prof.clientType}&app_id=250528&web=1&channel=dubox`;

                const hlsRes = await safeFetch(hlsEndpoint, {
                  method: 'GET',
                  requireTeraBoxHost: true,
                  timeoutMs: 5000,
                  headers: {
                    'User-Agent': BROWSER_UA,
                    Referer: `https://${streamHost === 'dm.terabox.com' ? 'www.terabox.com' : streamHost}/`,
                    ...(streamCookie ? { Cookie: streamCookie } : {}),
                  },
                });

                const m3u8Text = await hlsRes.response.text();
                if (m3u8Text.trim().startsWith('#EXTM3U')) {
                  pruneCaches();
                  const streamId = crypto.randomUUID();
                  const rewritten = rewriteHlsPlaylist(m3u8Text, hlsRes.finalUrl, streamId);
                  if (rewritten.segmentUrls.length > 0) {
                    HLS_CACHE.set(streamId, {
                      sourceUrl: rawUrl,
                      fid: candidate.fsId || targetFid,
                      playlistText: rewritten.playlistText,
                      segmentUrls: rewritten.segmentUrls,
                      cookieHeader: streamCookie,
                      referer: `https://${streamHost === 'dm.terabox.com' ? 'www.terabox.com' : streamHost}/`,
                      createdAt: Date.now(),
                    });
                    return {
                      mode: 'hls',
                      hlsUrl: `/api/terabox/hls/${streamId}`,
                      ...discoveredEmbeds,
                      shareUrl,
                      title: candidate.filename,
                      activeFid: candidate.fsId || '',
                      files: discoveredFiles,
                      _internal: { cacheId: streamId },
                    };
                  }
                }
              } catch {
                // try next profile / stream host
              }
            }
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

async function refreshStreamEntry(entry: CachedStreamEntry): Promise<boolean> {
  try {
    const refreshed = await resolveTeraBoxDirectStream(entry.sourceUrl, entry.fid);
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
}

async function refreshHlsEntry(entry: CachedHlsEntry): Promise<boolean> {
  try {
    const refreshed = await resolveTeraBoxDirectStream(entry.sourceUrl, entry.fid);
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
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/terabox/resolve', async (req: Request, res: Response) => {
    const rawUrl = req.query.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
      res.status(400).json({ ok: false, error: 'Missing or invalid query parameter: url' });
      return;
    }

    const rawFid = typeof req.query.fid === 'string' ? req.query.fid.replace(/[^0-9]/g, '') : '';

    try {
      const resolved = await resolveTeraBoxDirectStream(rawUrl.trim(), rawFid);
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
      if ((upstream.response.status === 401 || upstream.response.status === 403 || upstream.response.status === 410) && entry.sourceUrl) {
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

      res.status(upstreamRes.status);
      res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'video/mp2t');
      res.setHeader('Cache-Control', 'no-store');
      const len = upstreamRes.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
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
    const rangeHeader =
      typeof rawRange === 'string' && /^bytes=\d*-\d*$/i.test(rawRange.trim())
        ? rawRange.trim()
        : undefined;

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

      res.status(upstreamRes.status);
      res.setHeader('Content-Type', resolvedType);
      res.setHeader('Accept-Ranges', upstreamRes.headers.get('accept-ranges') || 'bytes');
      res.setHeader('Cache-Control', 'no-store');

      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);

      const contentRange = upstreamRes.headers.get('content-range');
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
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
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
