const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Load local .env if present (never commit .env to git)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (!(k in process.env)) process.env[k] = v;
      }
    }
  }
} catch {}

const FIREBASE_PROJECT_ID = 'versestream-1226d';

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function httpsRequestJson(urlStr, method, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (resp) => {
        let data = '';
        resp.on('data', (c) => (data += c));
        resp.on('end', () => {
          try {
            resolve({ status: resp.statusCode || 500, json: JSON.parse(data || '{}'), raw: data });
          } catch {
            resolve({ status: resp.statusCode || 500, json: {}, raw: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function getFirestoreAccessToken(clientEmail, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const signingInput = `${header}.${claim}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(signingInput);
  sign.end();
  const sig = sign.sign(privateKeyPem.replace(/\\n/g, '\n'));
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  const formBody = `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(jwt)}`;
  const tokenResp = await httpsRequestJson(
    'https://oauth2.googleapis.com/token',
    'POST',
    { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(formBody) },
    formBody
  );
  if (tokenResp.status < 200 || tokenResp.status >= 300 || !tokenResp.json.access_token) {
    throw new Error(`OAuth token failed: ${tokenResp.raw}`);
  }
  return tokenResp.json.access_token;
}

function parseUpiSms(rawMsg) {
  const text = String(rawMsg || '').trim();
  if (!text) return null;
  if (/\botp\b/i.test(text) || /\bdebited\b/i.test(text)) return null;
  if (!/\b(credited|received|deposited|cr\b)/i.test(text)) return null;
  const amtMatch = text.match(/(?:rs\.?|inr|₹)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
  const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;
  if (!amount || amount < 99) return null;
  const utrMatch = text.match(/\b(\d{12})\b/);
  if (!utrMatch) return null;
  return { utr: utrMatch[1], amount: Math.floor(amount) };
}

async function handleUpiWebhook(req, res, reqUrl) {
  const parsedUrl = new URL(reqUrl, 'https://versestreamapp.com');
  const expectedKey = process.env.UPI_WEBHOOK_SECRET || '';
  const providedKey = parsedUrl.searchParams.get('key') || req.headers['x-webhook-secret'] || '';
  if (!expectedKey || providedKey !== expectedKey) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }

  let msg = parsedUrl.searchParams.get('msg') || '';
  if (!msg && req.method === 'POST') {
    msg = await new Promise((resolve) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 16384) req.destroy();
      });
      req.on('end', () => {
        try {
          const j = JSON.parse(raw);
          resolve(j.msg || j.message || j.text || j.body || raw);
        } catch {
          const p = new URLSearchParams(raw);
          resolve(p.get('msg') || p.get('message') || p.get('text') || raw);
        }
      });
    });
  }

  const parsed = parseUpiSms(msg);
  if (!parsed) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ignored: true, reason: 'Not a >=99 credit SMS with 12-digit UTR' }));
    return;
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '';
  const privateKey = process.env.FIREBASE_PRIVATE_KEY || '';
  if (!clientEmail || !privateKey) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Missing FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY env vars' }));
    return;
  }

  try {
    const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
    const fsUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/verified_utrs?documentId=${parsed.utr}`;
    const payload = JSON.stringify({
      fields: {
        amount: { integerValue: String(parsed.amount) },
        used: { booleanValue: false },
        createdAt: { integerValue: String(Date.now()) },
      },
    });
    const fsResp = await httpsRequestJson(
      fsUrl,
      'POST',
      {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      payload
    );
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: fsResp.status < 300 || fsResp.status === 409, utr: parsed.utr, amount: parsed.amount, status: fsResp.status }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = path.resolve(__dirname);

// In-memory short-lived relay for TV/Emulator QR + 6-char Pairing Code login (90s TTL)
const tvSessions = new Map();
function pruneTvSessions() {
  const now = Date.now();
  for (const [k, v] of tvSessions.entries()) {
    if (now - v.createdAt > 90000) tvSessions.delete(k);
  }
}

// Christmas 2026 Redeem Codes (50 codes, persistent claimed state for shared Green/Red status)
const CHRISTMAS_CODES = [
  'XMAS26-K9M4P2', 'XMAS26-R7T2W8', 'XMAS26-B5N8Q3', 'XMAS26-H3J6V9', 'XMAS26-D8L4Z7',
  'XMAS26-F2C9X5', 'XMAS26-G6P3M8', 'XMAS26-W4S7N2', 'XMAS26-Y9Q5K4', 'XMAS26-T3V8H6',
  'XMAS26-M7Z2R9', 'XMAS26-N5X4D3', 'XMAS26-P8K6B7', 'XMAS26-J2W9F4', 'XMAS26-L4R7G5',
  'XMAS26-V9C3T8', 'XMAS26-Z6H2Y4', 'XMAS26-Q3N8J9', 'XMAS26-C7M5L2', 'XMAS26-S4F9P6',
  'XMAS26-A8D3W7', 'XMAS26-E2G6X9', 'XMAS26-U5B9V3', 'XMAS26-K4T7Q8', 'XMAS26-R9Y2M5',
  'XMAS26-C4H8N7', 'XMAS26-M2P6V5', 'XMAS26-T9W3K4', 'XMAS26-J7L2B8', 'XMAS26-Q5R9D6',
  'XMAS26-F8Z4G3', 'XMAS26-Y3N7X2', 'XMAS26-B6K5S9', 'XMAS26-W2D8M4', 'XMAS26-P9V3L7',
  'XMAS26-H4G6Q2', 'XMAS26-Z8J5T3', 'XMAS26-N3F7C9', 'XMAS26-L6X2R8', 'XMAS26-V5B4W6',
  'XMAS26-S9M3P7', 'XMAS26-K2Q8Y5', 'XMAS26-D7T4N6', 'XMAS26-G3C9H8', 'XMAS26-R6W2Z4',
  'XMAS26-U8P5J3', 'XMAS26-E9K7M2', 'XMAS26-A4V6F8', 'XMAS26-X7N3S5', 'XMAS26-Y2B9L4'
];
const CHRISTMAS_STATE_FILE = path.join(ROOT, 'christmas-codes-state.json');
const HOLD_DURATION_MS = 3 * 60 * 1000;
const FIRESTORE_CODES_CACHE_MS = 300_000; // 5 min cache to protect Spark 50K/day quota
let heldCodesMap = {};
try {
  if (fs.existsSync(CHRISTMAS_STATE_FILE)) {
    const rawState = JSON.parse(fs.readFileSync(CHRISTMAS_STATE_FILE, 'utf8') || '{}') || {};
    const nowInit = Date.now();
    for (const [k, v] of Object.entries(rawState)) {
      if (typeof v === 'number' && v > nowInit) heldCodesMap[k] = v;
    }
  }
} catch {
  heldCodesMap = {};
}
function saveClaimedCodes() {
  try {
    fs.writeFileSync(CHRISTMAS_STATE_FILE, JSON.stringify(heldCodesMap, null, 2), 'utf8');
  } catch {}
}

function getFirestoreCredentials() {
  let clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '';
  let privateKey = process.env.FIREBASE_PRIVATE_KEY || '';
  let projectId = FIREBASE_PROJECT_ID;
  if (!clientEmail || !privateKey) {
    const candidates = [
      path.join(ROOT, 'firebase-service-account.json'),
      'e:\\versestream-1226d-firebase-adminsdk-fbsvc-fd91200b8a.json',
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const sa = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (sa.client_email && sa.private_key) {
            clientEmail = sa.client_email;
            privateKey = sa.private_key;
            if (sa.project_id) projectId = sa.project_id;
            break;
          }
        }
      } catch {}
    }
  }
  return { clientEmail, privateKey, projectId };
}

let firestoreUsedCache = { at: 0, map: {} };
async function fetchFirestoreRedeemUsedMap(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && now - firestoreUsedCache.at < FIRESTORE_CODES_CACHE_MS) {
    return firestoreUsedCache.map;
  }
  const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
  if (!clientEmail || !privateKey) return firestoreUsedCache.map;
  try {
    const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
    const resp = await httpsRequestJson(
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/redeem_codes?pageSize=300`,
      'GET',
      { Authorization: `Bearer ${accessToken}` }
    );
    const nextMap = {};
    for (const doc of (resp.json && resp.json.documents) || []) {
      const codeId = doc.name.split('/').pop().toUpperCase();
      const usedVal = Boolean(doc.fields && doc.fields.used && doc.fields.used.booleanValue);
      nextMap[codeId] = usedVal;
    }
    firestoreUsedCache = { at: Date.now(), map: nextMap };
  } catch {}
  return firestoreUsedCache.map;
}

async function getChristmasCodesPayloadAsync(forceRefresh = false) {
  const cfg = loadAdminConfig();
  const usedMap = cfg.redeemPage.mode === 'coming_soon' && !forceRefresh
    ? firestoreUsedCache.map
    : await fetchFirestoreRedeemUsedMap(forceRefresh);
  const now = Date.now();
  let stateChanged = false;
  for (const [k, until] of Object.entries(heldCodesMap)) {
    if (!until || until <= now || usedMap[k] === true) {
      delete heldCodesMap[k];
      stateChanged = true;
    }
  }
  if (stateChanged) saveClaimedCodes();

  const list = CHRISTMAS_CODES.map((code) => {
    const used = Boolean(usedMap[code]);
    const reservedUntil = !used && heldCodesMap[code] > now ? heldCodesMap[code] : 0;
    const status = used ? 'redeemed' : (reservedUntil > 0 ? 'reserved' : 'available');
    return {
      code,
      status,
      claimed: used,
      reservedUntil,
    };
  });

  const redeemedCount = list.filter((c) => c.status === 'redeemed').length;
  const reservedCount = list.filter((c) => c.status === 'reserved').length;
  const availableCount = list.length - redeemedCount - reservedCount;

  return {
    ok: true,
    mode: cfg.redeemPage.mode,
    unlockAt: cfg.redeemPage.unlockAt,
    total: list.length,
    available: availableCount,
    reserved: reservedCount,
    claimed: redeemedCount,
    redeemed: redeemedCount,
    codes: list,
  };
}

const ADMIN_CONFIG_FILE = path.join(ROOT, 'admin-config.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const BUILT_IN_REPOS = [
  { name: 'Desi', url: 'https://raw.githubusercontent.com/Faisal0786/Desi/main/repo.json', builtIn: true },
  { name: 'AllForU', url: 'https://raw.githubusercontent.com/RVRBEAST76/allforu-repo/builds/repo.json', builtIn: true },
  { name: 'Ayu CloudStream Games', url: 'https://raw.githubusercontent.com/errorcode26/Ayu-CloudStream-Games/builds/repo.json', builtIn: true },
];
const CURATED_DEFAULT_NAMES = new Set([
  'movieshunt', 'movies4u', 'toonplay', 'ottsource', 'hdhub4u', 'moviesdrive',
  'vegamovies', '4khdhub', 'animedubhindi', 'animevilla', 'moviebox', 'watchdrama', 'aryavidya',
  'allott', 'anivortex', 'hindidrama', 'jiotv', 'piratexplay', 'simpmusic',
  'smarttube', 'watchanimeworld', 'livesports',
]);

async function fetchJsonFollow(urlStr, depth = 0) {
  if (depth > 3) throw new Error('Too many redirects');
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        headers: { 'User-Agent': 'VerseStream-Admin/1.0', Accept: 'application/json' },
      },
      (resp) => {
        if ([301, 302, 307, 308].includes(resp.statusCode) && resp.headers.location) {
          const nextUrl = new URL(resp.headers.location, urlStr).toString();
          resp.resume();
          fetchJsonFollow(nextUrl, depth + 1).then(resolve, reject);
          return;
        }
        let data = '';
        resp.on('data', (c) => (data += c));
        resp.on('end', () => {
          try {
            resolve({ status: resp.statusCode || 500, json: JSON.parse(data || 'null') });
          } catch (e) {
            resolve({ status: resp.statusCode || 500, json: null, parseError: e.message });
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('Request timed out')));
    req.end();
  });
}

const MULTI_SUB_PROVIDERS = {
  allott: ['Netflix', 'Prime Video', 'Hotstar', 'Disney+', 'Crunchyroll', 'MX Player', 'SonyLIV'],
  ottsource: ['Netflix Hindi', 'Amazon Prime Video', 'Jio Hotstar', 'Disney'],
  moviesdrive: ['MoviesDrive Hindi'],
  moviebox: ['MovieBox Native'],
  jiotv: ['📺 JIO TV (IND)'],
  livesports: ['Live Sports'],
};

function defaultAdminConfig() {
  return {
    redeemPage: {
      mode: 'coming_soon', // 'coming_soon' | 'live'
      unlockAt: '2026-12-20T12:00:00+05:30',
      bannerNote: '50 Free Pro Pass Redeem Codes unlock on 20 Dec 2026 at 12:00 PM IST.',
    },
    providers: {
      defaultHomeProvider: 'MoviesHunt',
      orderedProviders: [
        { name: 'MoviesHunt', internalName: 'MoviesHunt', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'Netflix', internalName: 'Netflix', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Prime Video', internalName: 'Prime Video', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Hotstar', internalName: 'Hotstar', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Disney+', internalName: 'Disney+', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'MovieBox Native', internalName: 'MovieBox Native', parentPlugin: 'MovieBox', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'PiratexPlay', internalName: 'PiratexPlay', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'AnimeVilla', internalName: 'AnimeVilla', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'AniVortex', internalName: 'AniVortex', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'WatchAnimeWorld', internalName: 'WatchAnimeWorld', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'HindiDrama', internalName: 'HindiDrama', repoName: 'AllForU', enabled: true, pinned: true },
        { name: '4KHDHub', internalName: '4KHDHub', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'Amazon Prime Video', internalName: 'Amazon Prime Video', parentPlugin: 'OTTSource', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'AnimeDubHindi', internalName: 'AnimeDubHindi', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'AryaVidya', internalName: 'AryaVidya', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'Crunchyroll', internalName: 'Crunchyroll', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Disney', internalName: 'Disney', parentPlugin: 'OTTSource', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'HDHub4u', internalName: 'HDHub4u', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'Jio Hotstar', internalName: 'Jio Hotstar', parentPlugin: 'OTTSource', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'Live Sports', internalName: 'Live Sports', parentPlugin: 'LiveSports', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Movies4U', internalName: 'Movies4U', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'MoviesDrive Hindi', internalName: 'MoviesDrive Hindi', parentPlugin: 'MoviesDrive', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'MX Player', internalName: 'MX Player', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'Netflix Hindi', internalName: 'Netflix Hindi', parentPlugin: 'OTTSource', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'SimpMusic', internalName: 'SimpMusic', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'SmartTube', internalName: 'SmartTube', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'SonyLIV', internalName: 'SonyLIV', parentPlugin: 'AllOTT', repoName: 'AllForU', enabled: true, pinned: true },
        { name: 'ToonPlay', internalName: 'ToonPlay', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'VegaMovies', internalName: 'VegaMovies', repoName: 'Desi', enabled: true, pinned: true },
        { name: 'WatchDrama', internalName: 'WatchDrama', repoName: 'Desi', enabled: true, pinned: true },
        { name: '📺 JIO TV (IND)', internalName: '📺 JIO TV (IND)', parentPlugin: 'JioTV', repoName: 'AllForU', enabled: true, pinned: true },
      ],
      extraRepos: BUILT_IN_REPOS.map((r) => ({ ...r })),
    },
    ads: {
      adsEnabled: true,
      cardGraceMin: 4.5,
      cardCooldownMin: 12.5,
      midRollMinutes: 30,
      lock1080p: true,
      lock4kPro: true,
    },
    announcement: {
      enabled: false,
      title: 'Christmas Pro Offer',
      message: 'Get 100% Ad-Free 4K streaming for just ₹99/mo!',
      ctaText: 'Go Pro',
    },
    upi: {
      upiId: 'ramsagar0143@sbi',
      priceInr: 99,
    },
    maintenance: {
      enabled: false,
      message: 'VerseStream is under quick maintenance. Please check back in a few minutes.',
    },
    support: {
      telegramUrl: 'https://t.me/viewverseofficial',
      websiteUrl: 'https://versestreamapp.com',
      supportEmail: 'support@versestreamapp.com',
    },
    features: {
      allow1080pAdUnlock: true,
      enableTvLogin: true,
      showGamesRepo: true,
      showLiveSports: true,
    },
    spotlight: [],
    plans: {
      flashSaleEnabled: false,
      flashSaleLabel: 'Festive Flash Sale',
      flashSaleEndsAt: '2026-12-26T23:59:59+05:30',
      items: [
        { id: 'weekly', name: '7 Days Mini Pass', days: 7, priceInr: 29, tag: 'Starter', enabled: true },
        { id: 'monthly', name: '1 Month Pro Pass', days: 30, priceInr: 99, tag: 'Popular', enabled: true },
        { id: 'quarterly', name: '3 Months Value Pass', days: 90, priceInr: 249, tag: 'Save 16%', enabled: true },
      ],
    },
    theme: {
      activeTheme: 'default', // 'default' | 'christmas' | 'diwali' | 'newyear' | 'cricket'
      customBannerText: '',
    },
    notifications: [
      { id: 'welcome-30', title: 'VerseStream v3.0 Live', body: 'Instant Gmail & Redeem Pro sync, faster 4K streaming, and festive themes.', tag: 'Update', createdAt: 1797500000000 },
    ],
    domainOverrides: [],
    siteContent: {
      downloadMirrors: [
        { label: 'Primary APK (v3.0)', url: 'https://github.com/thevibecodersagar/versestreamapp/releases/download/v3.0/VerseStream.apk' },
      ],
      faqs: [],
    },
    themeSchedule: {
      enabled: false,
      rules: [
        { name: 'Christmas Week', theme: 'christmas', startDate: '2026-12-20', endDate: '2026-12-26' },
        { name: 'New Year 2027', theme: 'newyear', startDate: '2026-12-30', endDate: '2027-01-03' },
      ],
    },
    referral: {
      enabled: true,
      inviterBonusDays: 5,
      friendBonusDays: 3,
      maxReferralsPerUser: 20,
    },
    cloudSync: {
      enabled: true,
      syncIntervalMinutes: 15,
      syncHistory: true,
      syncWatchlist: true,
    },
    geoRules: {
      enabled: false,
      inPriceInr: 99,
      inCooldownMin: 12.5,
      intlPriceUsd: '1.99',
      intlCooldownMin: 8.0,
    },
    playerBranding: {
      watermarkEnabled: false,
      watermarkText: 'VerseStream · @viewverseofficial',
      position: 'top-right',
      opacity: 0.35,
    },
    deepLinkShare: {
      enabled: true,
      baseUrl: 'https://versestreamapp.com/watch/',
      cardTagline: 'Watch in 4K Ad-Free on VerseStream App',
    },
  };
}

const DEFAULT_PINNED_SET = new Set([
  'movieshunt', 'netflix', 'prime video', 'hotstar', 'disney+',
  'moviebox native', 'moviebox', 'piratexplay', 'animevilla',
  'anivortex', 'watchanimeworld', 'hindidrama',
]);

function expandMultiProviders(list) {
  if (!Array.isArray(list)) return [];
  const hasAnyPin = list.some((x) => x && typeof x.pinned === 'boolean');
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || !item.name) continue;
    const key = String(item.internalName || item.name).trim().toLowerCase();
    const subs = MULTI_SUB_PROVIDERS[key];
    if (subs && subs.length) {
      for (const sub of subs) {
        const sk = sub.toLowerCase();
        if (seen.has(sk)) continue;
        seen.add(sk);
        out.push({
          ...item,
          name: sub,
          internalName: sub,
          parentPlugin: item.name,
          pinned: typeof item.pinned === 'boolean' ? item.pinned : DEFAULT_PINNED_SET.has(sk),
        });
      }
    } else {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...item,
        pinned: typeof item.pinned === 'boolean' ? item.pinned : (!hasAnyPin && DEFAULT_PINNED_SET.has(key)),
      });
    }
  }
  return out;
}

function loadAdminConfig() {
  const def = defaultAdminConfig();
  try {
    if (fs.existsSync(ADMIN_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8') || '{}');
      const merged = { ...def, ...parsed };
      if (!merged.providers) merged.providers = def.providers;
      if (!Array.isArray(merged.providers.extraRepos) || merged.providers.extraRepos.length === 0) {
        merged.providers.extraRepos = def.providers.extraRepos;
      }
      if (Array.isArray(merged.providers.orderedProviders)) {
        merged.providers.orderedProviders = expandMultiProviders(merged.providers.orderedProviders);
      }
      return merged;
    }
  } catch {}
  return def;
}

async function syncAdminConfigToFirestore(cfg) {
  try {
    const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
    if (!clientEmail || !privateKey) return;
    const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
    const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/app_config/live?updateMask.fieldPaths=json&updateMask.fieldPaths=updatedAt`;
    const payload = JSON.stringify({
      fields: {
        json: { stringValue: JSON.stringify(cfg) },
        updatedAt: { integerValue: String(Date.now()) },
      },
    });
    await httpsRequestJson(
      fsUrl,
      'PATCH',
      {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      payload
    );
  } catch {}
}

function saveAdminConfig(cfg) {
  fs.writeFileSync(ADMIN_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  syncAdminConfigToFirestore(cfg);
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function resolveFilePath(urlPath) {
  let reqPath;
  try {
    reqPath = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }

  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  }

  const candidate = path.resolve(ROOT, '.' + reqPath);
  if (candidate !== ROOT && !candidate.startsWith(ROOT + path.sep)) {
    return 'FORBIDDEN';
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }

  // Clean URL fallback (/terms-of-use -> /terms-of-use.html)
  if (!path.extname(candidate)) {
    const htmlCandidate = candidate + '.html';
    if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
      return htmlCandidate;
    }
  }

  return null;
}

const server = http.createServer((req, res) => {
  const reqUrl = req.url || '/';
  const cleanPathname = reqUrl.split('?')[0].replace(/\/+$/, '') || '/';

  if (cleanPathname === '/apk' || cleanPathname === '/tv' || (cleanPathname.startsWith('/downloads/') && cleanPathname.endsWith('.apk'))) {
    res.writeHead(302, {
      Location: 'https://github.com/thevibecodersagar/versestreamapp/releases/latest/download/VerseStream.apk',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end();
    return;
  }

  if (cleanPathname === '/api/app-config') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    const cfg = loadAdminConfig();
    if (cfg.themeSchedule && cfg.themeSchedule.enabled && Array.isArray(cfg.themeSchedule.rules)) {
      const todayIst = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
      const match = cfg.themeSchedule.rules.find((r) => r.startDate && r.endDate && todayIst >= r.startDate && todayIst <= r.endDate);
      if (match && match.theme) {
        cfg.theme = { ...(cfg.theme || {}), activeTheme: match.theme, scheduledName: match.name };
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, config: cfg }));
    return;
  }

  if (cleanPathname.startsWith('/api/admin/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (cleanPathname === '/api/admin/login' && req.method === 'POST') {
      readJsonBody(req)
        .then((body) => {
          const ok = String(body.password || '') === ADMIN_PASSWORD;
          res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok, error: ok ? undefined : 'Invalid Admin Password' }));
        })
        .catch(() => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Bad request' }));
        });
      return;
    }

    const adminKey = req.headers['x-admin-key'] || '';
    if (adminKey !== ADMIN_PASSWORD) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    if (cleanPathname === '/api/admin/dashboard' && req.method === 'GET') {
      (async () => {
        let ota = {};
        try {
          ota = JSON.parse(fs.readFileSync(path.join(ROOT, 'update.json'), 'utf8') || '{}');
        } catch {}
        const christmas = await getChristmasCodesPayloadAsync(false);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          config: loadAdminConfig(),
          ota,
          christmas,
        }));
      })().catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/repo-inspect' && req.method === 'GET') {
      const repoUrl = new URL(reqUrl, 'http://localhost').searchParams.get('url') || '';
      if (!/^https?:\/\//i.test(repoUrl)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid repo URL' }));
        return;
      }
      (async () => {
        const repoRes = await fetchJsonFollow(repoUrl);
        if (repoRes.status >= 400 || !repoRes.json) {
          throw new Error(`Repo fetch failed (HTTP ${repoRes.status})`);
        }
        const repoMeta = repoRes.json;
        const lists = Array.isArray(repoMeta.pluginLists) ? repoMeta.pluginLists : [];
        const cfg = loadAdminConfig();
        const installedList = (cfg.providers && cfg.providers.orderedProviders) || [];
        const installedKeys = new Set(
          installedList.map((p) => String(p.internalName || p.name || '').trim().toLowerCase())
        );

        const plugins = [];
        for (const listUrl of lists) {
          try {
            const listRes = await fetchJsonFollow(listUrl);
            const arr = Array.isArray(listRes.json)
              ? listRes.json
              : (listRes.json && Array.isArray(listRes.json.plugins) ? listRes.json.plugins : []);
            for (const item of arr) {
              if (!item || (!item.name && !item.internalName)) continue;
              const internalName = String(item.internalName || item.name || '').trim();
              const key = internalName.toLowerCase();
              plugins.push({
                name: String(item.name || internalName),
                internalName,
                url: String(item.url || ''),
                version: item.version || 1,
                tvTypes: Array.isArray(item.tvTypes) ? item.tvTypes : [],
                language: String(item.language || 'en'),
                description: String(item.description || ''),
                iconUrl: String(item.iconUrl || ''),
                status: Number(item.status ?? 1),
                isDefaultCurated: CURATED_DEFAULT_NAMES.has(key) || repoUrl.toLowerCase().includes('ayu-cloudstream-games'),
                installed: installedKeys.has(key),
              });
            }
          } catch {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          repo: {
            name: String(repoMeta.name || 'Repository'),
            description: String(repoMeta.description || ''),
            iconUrl: String(repoMeta.iconUrl || ''),
            url: repoUrl,
            pluginLists: lists,
          },
          plugins,
        }));
      })().catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/repo-plugin-toggle' && req.method === 'POST') {
      readJsonBody(req)
        .then((body) => {
          const action = body.action === 'remove' ? 'remove' : 'add';
          const plugin = body.plugin || {};
          const name = String(plugin.name || plugin.internalName || '').trim();
          const internalName = String(plugin.internalName || name).trim();
          if (!name) throw new Error('Plugin name required');
          const key = internalName.toLowerCase();

          const current = loadAdminConfig();
          const list = Array.isArray(current.providers && current.providers.orderedProviders)
            ? [...current.providers.orderedProviders]
            : [];

          let nextList;
          const subNames = MULTI_SUB_PROVIDERS[key] || null;
          if (action === 'remove') {
            nextList = list.filter((p) => {
              const pKey = String(p.internalName || p.name || '').trim().toLowerCase();
              const pParent = String(p.parentPlugin || '').trim().toLowerCase();
              return pKey !== key && String(p.name || '').trim().toLowerCase() !== name.toLowerCase() && pParent !== key && pParent !== name.toLowerCase();
            });
          } else if (subNames && subNames.length) {
            nextList = [...list];
            for (const sub of subNames) {
              const subLow = sub.toLowerCase();
              const idx = nextList.findIndex((p) => String(p.name || '').trim().toLowerCase() === subLow);
              if (idx >= 0) {
                nextList[idx] = { ...nextList[idx], parentPlugin: name, enabled: true, url: plugin.url || nextList[idx].url, repoName: plugin.repoName || nextList[idx].repoName };
              } else {
                nextList.push({
                  name: sub,
                  internalName: sub,
                  parentPlugin: name,
                  url: String(plugin.url || ''),
                  repoName: String(plugin.repoName || ''),
                  repoUrl: String(plugin.repoUrl || ''),
                  tvTypes: Array.isArray(plugin.tvTypes) ? plugin.tvTypes : [],
                  language: String(plugin.language || ''),
                  enabled: true,
                });
              }
            }
          } else {
            const exists = list.some((p) => {
              const pKey = String(p.internalName || p.name || '').trim().toLowerCase();
              return pKey === key || String(p.name || '').trim().toLowerCase() === name.toLowerCase();
            });
            nextList = exists
              ? list.map((p) => {
                  const pKey = String(p.internalName || p.name || '').trim().toLowerCase();
                  return (pKey === key || String(p.name || '').trim().toLowerCase() === name.toLowerCase())
                    ? { ...p, enabled: true, url: plugin.url || p.url, repoName: plugin.repoName || p.repoName }
                    : p;
                })
              : [
                  ...list,
                  {
                    name,
                    internalName,
                    url: String(plugin.url || ''),
                    repoName: String(plugin.repoName || ''),
                    repoUrl: String(plugin.repoUrl || ''),
                    tvTypes: Array.isArray(plugin.tvTypes) ? plugin.tvTypes : [],
                    language: String(plugin.language || ''),
                    enabled: true,
                  },
                ];
          }

          const updated = {
            ...current,
            providers: {
              ...current.providers,
              orderedProviders: nextList,
            },
          };
          saveAdminConfig(updated);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: updated }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/config' && req.method === 'POST') {
      readJsonBody(req)
        .then((body) => {
          const current = loadAdminConfig();
          const updated = {
            ...current,
            ...(body.redeemPage ? { redeemPage: { ...current.redeemPage, ...body.redeemPage } } : {}),
            ...(body.providers ? { providers: { ...current.providers, ...body.providers } } : {}),
            ...(body.ads ? { ads: { ...current.ads, ...body.ads } } : {}),
            ...(body.announcement ? { announcement: { ...current.announcement, ...body.announcement } } : {}),
            ...(body.upi ? { upi: { ...current.upi, ...body.upi } } : {}),
            ...(body.maintenance ? { maintenance: { ...current.maintenance, ...body.maintenance } } : {}),
            ...(body.support ? { support: { ...current.support, ...body.support } } : {}),
            ...(body.features ? { features: { ...current.features, ...body.features } } : {}),
            ...(Array.isArray(body.spotlight) ? { spotlight: body.spotlight } : {}),
            ...(body.plans ? { plans: { ...current.plans, ...body.plans } } : {}),
            ...(body.theme ? { theme: { ...current.theme, ...body.theme } } : {}),
            ...(Array.isArray(body.notifications) ? { notifications: body.notifications } : {}),
            ...(Array.isArray(body.domainOverrides) ? { domainOverrides: body.domainOverrides } : {}),
            ...(body.siteContent ? { siteContent: { ...current.siteContent, ...body.siteContent } } : {}),
            ...(body.themeSchedule ? { themeSchedule: { ...current.themeSchedule, ...body.themeSchedule } } : {}),
            ...(body.referral ? { referral: { ...current.referral, ...body.referral } } : {}),
            ...(body.cloudSync ? { cloudSync: { ...current.cloudSync, ...body.cloudSync } } : {}),
            ...(body.geoRules ? { geoRules: { ...current.geoRules, ...body.geoRules } } : {}),
            ...(body.playerBranding ? { playerBranding: { ...current.playerBranding, ...body.playerBranding } } : {}),
            ...(body.deepLinkShare ? { deepLinkShare: { ...current.deepLinkShare, ...body.deepLinkShare } } : {}),
          };
          saveAdminConfig(updated);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: updated }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/ota' && req.method === 'POST') {
      readJsonBody(req)
        .then((body) => {
          const uPath = path.join(ROOT, 'update.json');
          const dPath = path.join(ROOT, 'downloads', 'update.json');
          const cur = JSON.parse(fs.readFileSync(uPath, 'utf8') || '{}');
          const next = {
            ...cur,
            versionCode: Number(body.versionCode) || cur.versionCode,
            versionName: String(body.versionName || cur.versionName || '2.5'),
            forceUpdate: Boolean(body.forceUpdate),
            changelog: String(body.changelog ?? cur.changelog ?? ''),
          };
          fs.writeFileSync(uPath, JSON.stringify(next, null, 2), 'utf8');
          if (fs.existsSync(dPath)) fs.writeFileSync(dPath, JSON.stringify(next, null, 2), 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ota: next }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/analytics' && req.method === 'GET') {
      (async () => {
        const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
        if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const [usersResp, codesResp, utrsResp, reportsResp] = await Promise.all([
          httpsRequestJson(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users?pageSize=300`, 'GET', { Authorization: `Bearer ${accessToken}` }),
          httpsRequestJson(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/redeem_codes?pageSize=300`, 'GET', { Authorization: `Bearer ${accessToken}` }),
          httpsRequestJson(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/verified_utrs?pageSize=300`, 'GET', { Authorization: `Bearer ${accessToken}` }),
          httpsRequestJson(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/reports?pageSize=200`, 'GET', { Authorization: `Bearer ${accessToken}` }),
        ]);
        const now = Date.now();
        const users = (usersResp.json.documents || []);
        const activeProUsers = users.filter((d) => {
          const f = d.fields || {};
          return Boolean(f.isPremium && f.isPremium.booleanValue) && Number((f.expiryDate && f.expiryDate.integerValue) || 0) > now;
        }).length;
        const codes = (codesResp.json.documents || []);
        const redeemedCodes = codes.filter((d) => Boolean(d.fields && d.fields.used && d.fields.used.booleanValue)).length;
        const utrs = (utrsResp.json.documents || []);
        const totalRevenue = utrs.reduce((acc, d) => acc + Number((d.fields && d.fields.amount && d.fields.amount.integerValue) || 0), 0);
        const reports = (reportsResp.json.documents || []);
        const openReports = reports.filter((d) => !Boolean(d.fields && d.fields.resolved && d.fields.resolved.booleanValue)).length;

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          analytics: {
            totalUsers: users.length,
            activeProUsers,
            freeUsers: Math.max(0, users.length - activeProUsers),
            totalCodes: codes.length,
            redeemedCodes,
            availableCodes: Math.max(0, codes.length - redeemedCodes),
            totalUtrs: utrs.length,
            totalRevenueInr: totalRevenue,
            totalReports: reports.length,
            openReports,
          },
        }));
      })().catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/reports' && req.method === 'GET') {
      (async () => {
        const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
        if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const resp = await httpsRequestJson(
          `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/reports?pageSize=100`,
          'GET',
          { Authorization: `Bearer ${accessToken}` }
        );
        const reports = (resp.json.documents || []).map((d) => {
          const f = d.fields || {};
          return {
            id: d.name.split('/').pop(),
            type: (f.type && f.type.stringValue) || 'request',
            title: (f.title && f.title.stringValue) || '',
            details: (f.details && f.details.stringValue) || '',
            contact: (f.contact && f.contact.stringValue) || '',
            resolved: Boolean(f.resolved && f.resolved.booleanValue),
            createdAt: Number((f.createdAt && f.createdAt.integerValue) || 0),
          };
        }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, reports }));
      })().catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/reports/resolve' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const id = String(body.id || '').trim();
          const resolved = body.resolved !== false;
          if (!id) throw new Error('Report ID required');
          const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
          if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
          const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
          const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/reports/${encodeURIComponent(id)}?updateMask.fieldPaths=resolved`;
          const payload = JSON.stringify({ fields: { resolved: { booleanValue: resolved } } });
          await httpsRequestJson(fsUrl, 'PATCH', {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }, payload);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, id, resolved }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/git-sync' && req.method === 'POST') {
      const { exec } = require('child_process');
      exec('git add admin-config.json update.json downloads/update.json christmas-codes-state.json && git commit -m "Admin config & OTA update" && git push', { cwd: ROOT }, (err, stdout, stderr) => {
        if (err) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: (stderr || err.message).slice(0, 300), output: stdout }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, output: stdout || 'Synced to GitHub' }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/firebase-overview' && req.method === 'GET') {
      (async () => {
        const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
        if (!clientEmail || !privateKey) {
          throw new Error('Firebase service account JSON not found');
        }
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const [usersResp, grantsResp, utrsResp] = await Promise.all([
          httpsRequestJson(
            `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users?pageSize=200`,
            'GET',
            { Authorization: `Bearer ${accessToken}` }
          ),
          httpsRequestJson(
            `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/admin_grants?pageSize=200`,
            'GET',
            { Authorization: `Bearer ${accessToken}` }
          ),
          httpsRequestJson(
            `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/verified_utrs?pageSize=50`,
            'GET',
            { Authorization: `Bearer ${accessToken}` }
          ),
        ]);
        const now = Date.now();
        const adminGrants = (grantsResp.json.documents || []).map((doc) => {
          const f = doc.fields || {};
          const email = (f.email && f.email.stringValue) || doc.name.split('/').pop();
          const expiryMs = Number((f.expiryDate && f.expiryDate.integerValue) || 0);
          const isPremium = Boolean(f.isPremium && f.isPremium.booleanValue);
          const days = Number((f.days && f.days.integerValue) || 30);
          const activeNow = isPremium && expiryMs > now;
          const daysRemaining = activeNow ? Math.max(1, Math.ceil((expiryMs - now) / 86400000)) : 0;
          return {
            email: email.toLowerCase(),
            isPremium,
            activeNow,
            expiryDateMs: expiryMs,
            days,
            daysRemaining,
            addedAt: Number((f.addedAt && f.addedAt.integerValue) || 0),
            updatedAt: Number((f.updatedAt && f.updatedAt.integerValue) || 0),
            note: (f.note && f.note.stringValue) || '',
          };
        }).sort((a, b) => (b.updatedAt || b.addedAt || 0) - (a.updatedAt || a.addedAt || 0));

        const adminEmailSet = new Set(adminGrants.map((g) => g.email.toLowerCase()));

        const users = (usersResp.json.documents || []).map((doc) => {
          const f = doc.fields || {};
          const uid = doc.name.split('/').pop();
          const email = ((f.email && f.email.stringValue) || '').trim();
          const expiryMs = Number((f.expiryDate && f.expiryDate.integerValue) || 0);
          const isPremium = Boolean(f.isPremium && f.isPremium.booleanValue);
          const paymentId = (f.paymentId && f.paymentId.stringValue) || '';
          const activeNow = isPremium && expiryMs > now;
          const daysRemaining = activeNow ? Math.max(1, Math.ceil((expiryMs - now) / 86400000)) : 0;
          return {
            uid,
            email,
            isPremium,
            activeNow,
            expiryDateMs: expiryMs,
            daysRemaining,
            paymentId,
          };
        }).sort((a, b) => (b.expiryDateMs || 0) - (a.expiryDateMs || 0));

        const selfPaidUsers = users.filter((u) => {
          const em = u.email.toLowerCase();
          if (em && adminEmailSet.has(em)) return false;
          if (String(u.paymentId || '').startsWith('ADMIN_')) return false;
          return Boolean(u.paymentId) || u.isPremium || u.expiryDateMs > 0;
        });

        const utrs = (utrsResp.json.documents || []).map((doc) => {
          const f = doc.fields || {};
          return {
            utr: doc.name.split('/').pop(),
            amount: Number((f.amount && f.amount.integerValue) || 0),
            used: Boolean(f.used && f.used.booleanValue),
            createdAt: Number((f.createdAt && f.createdAt.integerValue) || 0),
          };
        }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, adminGrants, selfPaidUsers, users, utrs }));
      })().catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }

    if (cleanPathname === '/api/admin/gmail-pro' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const email = String(body.email || '').trim().toLowerCase();
          const action = body.action === 'deactivate' ? 'deactivate' : 'grant';
          const days = Math.max(1, Math.min(3650, parseInt(body.days, 10) || 30));
          const note = String(body.note || '').trim().slice(0, 120);
          if (!email || !email.includes('@')) throw new Error('Valid Gmail address is required');

          const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
          if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
          const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);

          const now = Date.now();
          const isPremium = action === 'grant';
          const expiryDateMs = isPremium ? now + days * 86400000 : 0;

          // 1. Check existing admin_grants/{email} to preserve addedAt
          const grantDocUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/admin_grants/${encodeURIComponent(email)}`;
          let addedAt = now;
          try {
            const prev = await httpsRequestJson(grantDocUrl, 'GET', { Authorization: `Bearer ${accessToken}` });
            if (prev.status === 200 && prev.json && prev.json.fields && prev.json.fields.addedAt) {
              addedAt = Number(prev.json.fields.addedAt.integerValue || now);
            }
          } catch {}

          // 2. Upsert admin_grants/{email}
          const grantPayload = JSON.stringify({
            fields: {
              email: { stringValue: email },
              isPremium: { booleanValue: isPremium },
              days: { integerValue: String(days) },
              expiryDate: { integerValue: String(expiryDateMs) },
              addedAt: { integerValue: String(addedAt) },
              updatedAt: { integerValue: String(now) },
              note: { stringValue: note },
            },
          });
          const grantResp = await httpsRequestJson(
            `${grantDocUrl}?updateMask.fieldPaths=email&updateMask.fieldPaths=isPremium&updateMask.fieldPaths=days&updateMask.fieldPaths=expiryDate&updateMask.fieldPaths=addedAt&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=note`,
            'PATCH',
            {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(grantPayload),
            },
            grantPayload
          );
          if (grantResp.status >= 300) throw new Error(`Firestore grant error HTTP ${grantResp.status}`);

          // 3. Also sync immediately to any matching user doc(s) in `users` collection
          let matchedUids = 0;
          try {
            const usersResp = await httpsRequestJson(
              `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users?pageSize=200`,
              'GET',
              { Authorization: `Bearer ${accessToken}` }
            );
            const docs = (usersResp.json && usersResp.json.documents) || [];
            for (const d of docs) {
              const docEmail = ((d.fields && d.fields.email && d.fields.email.stringValue) || '').trim().toLowerCase();
              if (docEmail === email) {
                const uid = d.name.split('/').pop();
                const userPatchUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=email&updateMask.fieldPaths=isPremium&updateMask.fieldPaths=expiryDate&updateMask.fieldPaths=paymentId&updateMask.fieldPaths=updatedAt`;
                const userPayload = JSON.stringify({
                  fields: {
                    email: { stringValue: email },
                    isPremium: { booleanValue: isPremium },
                    expiryDate: { integerValue: String(expiryDateMs) },
                    paymentId: { stringValue: isPremium ? `ADMIN_GMAIL_${days}D` : 'ADMIN_REVOKED' },
                    updatedAt: { integerValue: String(now) },
                  },
                });
                await httpsRequestJson(userPatchUrl, 'PATCH', {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(userPayload),
                }, userPayload);
                matchedUids++;
              }
            }
          } catch {}

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, email, isPremium, days, expiryDateMs, matchedUids }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/user-pro' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const uid = String(body.uid || '').trim();
          const email = String(body.email || '').trim();
          const action = body.action === 'revoke' ? 'revoke' : 'grant';
          const days = Math.max(1, Math.min(3650, parseInt(body.days, 10) || 30));
          if (!uid) throw new Error('User UID is required');

          const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
          if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
          const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);

          const now = Date.now();
          const isPremium = action === 'grant';
          const expiryDateMs = isPremium ? now + days * 86400000 : 0;
          const paymentId = isPremium ? `ADMIN_GRANT_${days}D` : 'ADMIN_REVOKED';

          const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=email&updateMask.fieldPaths=isPremium&updateMask.fieldPaths=expiryDate&updateMask.fieldPaths=paymentId&updateMask.fieldPaths=updatedAt`;
          const payload = JSON.stringify({
            fields: {
              email: { stringValue: email },
              isPremium: { booleanValue: isPremium },
              expiryDate: { integerValue: String(expiryDateMs) },
              paymentId: { stringValue: paymentId },
              updatedAt: { integerValue: String(now) },
            },
          });
          const resp = await httpsRequestJson(
            fsUrl,
            'PATCH',
            {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
            payload
          );
          if (resp.status >= 300) throw new Error(`Firestore HTTP ${resp.status}`);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, uid, isPremium, expiryDateMs }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/utr-add' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const utr = String(body.utr || '').trim();
          const amount = Math.max(1, parseInt(body.amount, 10) || 99);
          if (!/^\d{12}$/.test(utr)) throw new Error('UTR must be exact 12 digits');

          const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
          if (!clientEmail || !privateKey) throw new Error('Firebase service account JSON not found');
          const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);

          const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/verified_utrs?documentId=${encodeURIComponent(utr)}`;
          const payload = JSON.stringify({
            fields: {
              amount: { integerValue: String(amount) },
              used: { booleanValue: false },
              createdAt: { integerValue: String(Date.now()) },
            },
          });
          const resp = await httpsRequestJson(
            fsUrl,
            'POST',
            {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
            payload
          );
          if (resp.status >= 300 && resp.status !== 409) throw new Error(`Firestore HTTP ${resp.status}`);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, utr, amount }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/codes/reset' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          if (body.code) {
            delete heldCodesMap[String(body.code).trim().toUpperCase()];
          } else {
            heldCodesMap = {};
          }
          saveClaimedCodes();
          const christmas = await getChristmasCodesPayloadAsync(false);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, christmas }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    async function syncCodesToFirestore(codesList, days, campaign, validUntil = '') {
      const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
      if (!clientEmail || !privateKey) {
        return { firestoreSynced: 0, firestoreFailed: codesList.length, firebaseError: 'Firebase service account JSON not found' };
      }
      let firestoreSynced = 0;
      let firestoreFailed = 0;
      let firebaseError = '';
      try {
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const nowMs = String(Date.now());
        const batchSize = 10;
        for (let i = 0; i < codesList.length; i += batchSize) {
          const slice = codesList.slice(i, i + batchSize);
          await Promise.all(
            slice.map(async (code) => {
              try {
                const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/redeem_codes?documentId=${encodeURIComponent(code)}`;
                const fields = {
                  used: { booleanValue: false },
                  days: { integerValue: String(days) },
                  campaign: { stringValue: campaign },
                  createdAt: { integerValue: nowMs },
                };
                if (validUntil) {
                  fields.validUntil = { stringValue: String(validUntil) };
                }
                const payload = JSON.stringify({ fields });
                const resp = await httpsRequestJson(
                  fsUrl,
                  'POST',
                  {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                  },
                  payload
                );
                if (resp.status < 300 || resp.status === 409) firestoreSynced++;
                else firestoreFailed++;
              } catch {
                firestoreFailed++;
              }
            })
          );
        }
      } catch (e) {
        firebaseError = e.message;
        firestoreFailed = codesList.length;
      }
      return { firestoreSynced, firestoreFailed, firebaseError };
    }

    async function deleteCodeFromFirestore(code) {
      const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
      if (!clientEmail || !privateKey) {
        return { firestoreDeleted: false, firebaseError: 'Firebase service account JSON not found' };
      }
      try {
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/redeem_codes/${encodeURIComponent(code)}`;
        const resp = await httpsRequestJson(fsUrl, 'DELETE', {
          Authorization: `Bearer ${accessToken}`,
        });
        return {
          firestoreDeleted: resp.status < 300 || resp.status === 404,
          firebaseError: resp.status >= 300 && resp.status !== 404 ? `HTTP ${resp.status}` : '',
        };
      } catch (e) {
        return { firestoreDeleted: false, firebaseError: e.message };
      }
    }

    if (cleanPathname === '/api/admin/codes/add' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const code = String(body.code || '').trim().toUpperCase();
          const validUntil = String(body.validUntil || '').trim();
          let days = parseInt(body.days, 10) || 30;
          if (validUntil) {
            const endMs = new Date(`${validUntil}T23:59:59+05:30`).getTime();
            if (!Number.isNaN(endMs)) {
              const diffDays = Math.ceil((endMs - Date.now()) / 86400000);
              days = Math.max(1, Math.min(3650, diffDays));
            }
          }
          days = Math.max(1, Math.min(3650, days));
          if (code.length < 6 || !/^[A-Z0-9_-]+$/.test(code)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Code must be >=6 alphanumeric/hyphen chars' }));
            return;
          }
          const syncRes = await syncCodesToFirestore([code], days, 'Manual', validUntil);
          if (!CHRISTMAS_CODES.includes(code)) CHRISTMAS_CODES.unshift(code);
          delete heldCodesMap[code];
          saveClaimedCodes();
          const christmas = await getChristmasCodesPayloadAsync(false);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            code,
            days,
            validUntil,
            firestoreSynced: syncRes.firestoreSynced,
            firebaseError: syncRes.firebaseError,
            christmas,
          }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/codes/remove' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const code = String(body.code || '').trim().toUpperCase();
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Code required' }));
            return;
          }
          const delRes = await deleteCodeFromFirestore(code);
          const idx = CHRISTMAS_CODES.indexOf(code);
          if (idx !== -1) CHRISTMAS_CODES.splice(idx, 1);
          delete heldCodesMap[code];
          saveClaimedCodes();
          const christmas = await getChristmasCodesPayloadAsync(false);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            code,
            firestoreDeleted: delRes.firestoreDeleted,
            firebaseError: delRes.firebaseError,
            christmas,
          }));
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }

    if (cleanPathname === '/api/admin/codes/generate' && req.method === 'POST') {
      readJsonBody(req)
        .then(async (body) => {
          const festival = String(body.festival || 'Festival').trim() || 'Festival';
          let prefix = String(body.prefix || '')
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
            .slice(0, 12);
          if (!prefix) {
            prefix = festival.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'VSPRO';
          }
          const count = Math.max(1, Math.min(200, parseInt(body.count, 10) || 10));
          const days = Math.max(1, Math.min(3650, parseInt(body.days, 10) || 30));
          const addToWebList = body.addToWebList !== false;
          const replaceWebList = Boolean(body.replaceWebList);

          const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          const existingSet = new Set(CHRISTMAS_CODES);
          const generated = [];
          let guard = 0;
          while (generated.length < count && guard < count * 30) {
            guard++;
            let suffix = '';
            for (let i = 0; i < 6; i++) {
              suffix += alphabet[crypto.randomInt(0, alphabet.length)];
            }
            const code = `${prefix}-${suffix}`;
            if (!existingSet.has(code) && !generated.includes(code)) {
              generated.push(code);
            }
          }

          const syncRes = await syncCodesToFirestore(generated, days, festival);

          if (addToWebList) {
            if (replaceWebList) {
              CHRISTMAS_CODES.length = 0;
              heldCodesMap = {};
            }
            for (let i = generated.length - 1; i >= 0; i--) {
              if (!CHRISTMAS_CODES.includes(generated[i])) {
                CHRISTMAS_CODES.unshift(generated[i]);
              }
              delete heldCodesMap[generated[i]];
            }
            saveClaimedCodes();
          }

          const christmas = await getChristmasCodesPayloadAsync(false);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              festival,
              prefix,
              days,
              count: generated.length,
              firestoreSynced: syncRes.firestoreSynced,
              firestoreFailed: syncRes.firestoreFailed,
              firebaseError: syncRes.firebaseError,
              codes: generated,
              christmas,
            })
          );
        })
        .catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }
  }

  if (cleanPathname === '/api/reports' && req.method === 'POST') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    readJsonBody(req)
      .then(async (body) => {
        const type = String(body.type || 'request').trim().slice(0, 30);
        const title = String(body.title || '').trim().slice(0, 140);
        const details = String(body.details || '').trim().slice(0, 600);
        const contact = String(body.contact || '').trim().slice(0, 100);
        if (!title) throw new Error('Title is required');
        const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
        if (!clientEmail || !privateKey) throw new Error('Firebase not configured');
        const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
        const docId = `rep_${Date.now()}_${crypto.randomInt(100, 999)}`;
        const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/reports?documentId=${encodeURIComponent(docId)}`;
        const payload = JSON.stringify({
          fields: {
            type: { stringValue: type },
            title: { stringValue: title },
            details: { stringValue: details },
            contact: { stringValue: contact },
            resolved: { booleanValue: false },
            createdAt: { integerValue: String(Date.now()) },
          },
        });
        await httpsRequestJson(fsUrl, 'POST', {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        }, payload);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, id: docId }));
      })
      .catch((err) => {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
    return;
  }

  if (cleanPathname === '/api/christmas-codes' || cleanPathname === '/api/christmas-codes/claim') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (cleanPathname === '/api/christmas-codes' && req.method === 'GET') {
      getChristmasCodesPayloadAsync(false)
        .then((payload) => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(payload));
        })
        .catch((err) => {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }
    if (cleanPathname === '/api/christmas-codes/claim' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 4096) req.destroy();
      });
      req.on('end', async () => {
        try {
          const data = JSON.parse(raw || '{}');
          const code = String(data.code || '').trim().toUpperCase();
          if (!CHRISTMAS_CODES.includes(code)) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid code' }));
            return;
          }
          const usedMap = await fetchFirestoreRedeemUsedMap(false);
          const now = Date.now();
          if (usedMap[code] === true) {
            const payload = await getChristmasCodesPayloadAsync(false);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, alreadyRedeemed: true, code, ...payload }));
            return;
          }
          if (heldCodesMap[code] && heldCodesMap[code] > now) {
            const payload = await getChristmasCodesPayloadAsync(false);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, alreadyReserved: true, code, ...payload }));
            return;
          }
          heldCodesMap[code] = now + HOLD_DURATION_MS;
          saveClaimedCodes();
          const payload = await getChristmasCodesPayloadAsync(false);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, code, reservedUntil: heldCodesMap[code], ...payload }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        }
      });
      return;
    }
  }

  if (cleanPathname === '/api/upi-webhook') {
    handleUpiWebhook(req, res, reqUrl);
    return;
  }

  if (cleanPathname === '/api/tv-session') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    pruneTvSessions();

    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 32768) req.destroy();
      });
      req.on('end', () => {
        try {
          const data = JSON.parse(raw || '{}');
          const sessionId = String(data.sessionId || '').trim();
          const pairCode = String(data.pairCode || '').trim().toUpperCase();
          const idToken = String(data.idToken || '').trim();
          const accessToken = String(data.accessToken || '').trim();
          if (!sessionId || !pairCode || (!idToken && !accessToken)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Missing sessionId, pairCode, or token' }));
            return;
          }
          tvSessions.set(sessionId, {
            pairCode,
            idToken,
            accessToken,
            email: String(data.email || ''),
            displayName: String(data.displayName || ''),
            createdAt: Date.now(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
      });
      return;
    }

    if (req.method === 'GET') {
      const parsed = new URL(reqUrl, 'http://localhost');
      const sessionId = (parsed.searchParams.get('session') || '').trim();
      const code = (parsed.searchParams.get('code') || '').trim().toUpperCase();
      const entry = tvSessions.get(sessionId);
      if (!entry || !code || entry.pairCode !== code) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'pending' }));
        return;
      }
      tvSessions.delete(sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'authenticated',
        idToken: entry.idToken,
        accessToken: entry.accessToken || '',
        email: entry.email,
        displayName: entry.displayName,
      }));
      return;
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Healthcheck endpoint for cloud platforms (Voroa / Render / Railway)
  if (req.url === '/health' || req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  const accept = String(req.headers.accept || '').toLowerCase();
  const isHomepage = cleanPathname === '/' || cleanPathname === '/index.html';
  const reqTarget = isHomepage && accept.includes('text/markdown') ? '/index.md' : (req.url || '/');
  let filePath = resolveFilePath(reqTarget);
  if (!filePath && !path.extname(cleanPathname)) {
    filePath = resolveFilePath(cleanPathname + '.html');
  }
  if (filePath === 'FORBIDDEN') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Access Denied');
    return;
  }

  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isApk = ext === '.apk';
    const isAsset = filePath.startsWith(path.join(ROOT, 'assets') + path.sep);

    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    };

    if (isHomepage) {
      headers['Link'] = '</llms.txt>; rel="llms-txt", </index.md>; rel="alternate"; type="text/markdown", </.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"';
      headers['Vary'] = 'Accept';
    }

    if (isApk) {
      headers['Content-Disposition'] = 'attachment';
      headers['Cache-Control'] = 'public, max-age=2592000, immutable';
    } else if (isAsset) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    } else if (ext === '.json') {
      headers['Cache-Control'] = 'public, max-age=300';
    } else {
      headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
    }

    const range = req.headers.range;
    if (range && req.method === 'GET') {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : stats.size - 1;
        if (start >= stats.size || end >= stats.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
          res.end();
          return;
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }

    headers['Content-Length'] = stats.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
});

async function hydrateAdminConfigFromFirestore() {
  try {
    const { clientEmail, privateKey, projectId } = getFirestoreCredentials();
    if (!clientEmail || !privateKey) return;
    const accessToken = await getFirestoreAccessToken(clientEmail, privateKey);
    const fsUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/app_config/live`;
    const resp = await httpsRequestJson(fsUrl, 'GET', { Authorization: `Bearer ${accessToken}` });
    const raw = resp.json && resp.json.fields && resp.json.fields.json && resp.json.fields.json.stringValue;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (parsed.providers && Array.isArray(parsed.providers.orderedProviders)) {
          parsed.providers.orderedProviders = expandMultiProviders(parsed.providers.orderedProviders);
        }
        fs.writeFileSync(ADMIN_CONFIG_FILE, JSON.stringify(parsed, null, 2), 'utf8');
        console.log('Hydrated admin-config.json from Firestore app_config/live');
      }
    }
  } catch {}
}

server.listen(PORT, HOST, () => {
  console.log(`VerseStream server listening on http://${HOST}:${PORT}`);
  hydrateAdminConfigFromFirestore();
});

