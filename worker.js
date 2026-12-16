const GITHUB_RAW_BASE =
  'https://github.com/thevibecodersagar/versestreamapp/raw/main';
const GITHUB_LATEST_APK =
  'https://github.com/thevibecodersagar/versestreamapp/releases/latest/download/VerseStream.apk';
const FIREBASE_PROJECT_ID = 'versestream-1226d';

function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
  const pemClean = privateKeyPem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const keyBytes = Uint8Array.from(atob(pemClean), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(jwt)}`,
  });
  const tokenData = await tokenResp.json();
  if (!tokenResp.ok || !tokenData.access_token) {
    throw new Error(`OAuth token failed: ${JSON.stringify(tokenData)}`);
  }
  return tokenData.access_token;
}

function parseUpiSms(rawMsg) {
  const text = (rawMsg || '').trim();
  if (!text) return null;
  if (/\botp\b/i.test(text) || /\bdebited\b/i.test(text)) return null;
  const isCredit = /\b(credited|received|deposited|cr\b)/i.test(text);
  if (!isCredit) return null;

  const amtMatch = text.match(/(?:rs\.?|inr|₹)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
  const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;
  if (!amount || amount < 99) return null;

  const utrMatch = text.match(/\b(\d{12})\b/);
  if (!utrMatch) return null;
  return { utr: utrMatch[1], amount: Math.floor(amount) };
}

async function handleUpiWebhook(request, env, url) {
  const expectedKey = env.UPI_WEBHOOK_SECRET || '';
  const providedKey = url.searchParams.get('key') || request.headers.get('X-Webhook-Secret') || '';
  if (!expectedKey || providedKey !== expectedKey) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let msg = url.searchParams.get('msg') || '';
  if (!msg && request.method === 'POST') {
    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    const rawBody = await request.text();
    if (contentType.includes('application/json')) {
      try {
        const j = JSON.parse(rawBody);
        msg = j.msg || j.message || j.text || j.body || '';
      } catch (_) {}
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      const p = new URLSearchParams(rawBody);
      msg = p.get('msg') || p.get('message') || p.get('text') || '';
    } else {
      msg = rawBody;
    }
  }

  const parsed = parseUpiSms(msg);
  if (!parsed) {
    return new Response(JSON.stringify({ ok: true, ignored: true, reason: 'Not a >=99 credit SMS with 12-digit UTR' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing Firebase service account secrets' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const accessToken = await getFirestoreAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
    const fsUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/verified_utrs?documentId=${parsed.utr}`;
    const fsResp = await fetch(fsUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          amount: { integerValue: String(parsed.amount) },
          used: { booleanValue: false },
          createdAt: { integerValue: String(Date.now()) },
        },
      }),
    });
    return new Response(
      JSON.stringify({ ok: fsResp.ok || fsResp.status === 409, utr: parsed.utr, amount: parsed.amount, status: fsResp.status }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cleanPath = url.pathname.replace(/\/+$/, '');

    if (cleanPath === '/api/upi-webhook') {
      return handleUpiWebhook(request, env, url);
    }

    // Direct TV Downloader & universal short links — always redirect to latest release APK
    if (cleanPath === '/apk' || cleanPath === '/tv') {
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(
          fetch('https://countapi.mileshilliard.com/api/v1/hit/versestream_v1_universal').catch(() => { })
        );
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: GITHUB_LATEST_APK,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }

    // Redirect APK downloads to GitHub's Fastly CDN so Cloudflare's 25 MiB asset limit is bypassed
    if (url.pathname.startsWith('/downloads/') && url.pathname.endsWith('.apk')) {
      return Response.redirect(`${GITHUB_RAW_BASE}${url.pathname}`, 302);
    }

    const linkHeader =
      '</llms.txt>; rel="llms-txt", </index.md>; rel="alternate"; type="text/markdown", </.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"';
    const isHomepage = cleanPath === '' || cleanPath === '/' || cleanPath === '/index.html';
    const accept = (request.headers.get('Accept') || '').toLowerCase();

    // Serve Markdown representation when an agent asks for Accept: text/markdown on homepage
    if (isHomepage && accept.includes('text/markdown')) {
      const mdUrl = new URL('/index.md', request.url);
      const mdResp = await env.ASSETS.fetch(new Request(mdUrl, request));
      const mdHeaders = new Headers(mdResp.headers);
      mdHeaders.set('Content-Type', 'text/markdown; charset=utf-8');
      mdHeaders.set('Vary', 'Accept');
      mdHeaders.set('Link', linkHeader);
      return new Response(mdResp.body, { status: mdResp.status, headers: mdHeaders });
    }

    // Serve all static assets (HTML, CSS, JS, images, update.json, sitemap.xml, llms.txt, .well-known)
    const response = await env.ASSETS.fetch(request);

    // Clean URL fallback (/terms-of-use -> /terms-of-use.html, /about -> /about.html, /contact -> /contact.html)
    if (response.status === 404 && !url.pathname.includes('.')) {
      const cleanUrl = new URL(request.url);
      cleanUrl.pathname = `${url.pathname.replace(/\/$/, '')}.html`;
      const cleanResp = await env.ASSETS.fetch(new Request(cleanUrl, request));
      if (cleanResp.status !== 404) {
        return cleanResp;
      }
    }

    // Attach RFC 8288 Link header, Vary: Accept & security headers on homepage HTML responses
    if (isHomepage && response.status === 200) {
      const newHeaders = new Headers(response.headers);
      newHeaders.set('Link', linkHeader);
      newHeaders.set('Vary', 'Accept');
      newHeaders.set('X-Content-Type-Options', 'nosniff');
      newHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      newHeaders.set('X-Frame-Options', 'SAMEORIGIN');
      return new Response(response.body, { status: response.status, headers: newHeaders });
    }

    // Ensure proper Content-Type & CORS on SEP-1649 MCP Server Card
    if (cleanPath === '/.well-known/mcp/server-card.json' && response.status === 200) {
      const jsonHeaders = new Headers(response.headers);
      jsonHeaders.set('Content-Type', 'application/json; charset=utf-8');
      jsonHeaders.set('Access-Control-Allow-Origin', '*');
      return new Response(response.body, { status: response.status, headers: jsonHeaders });
    }

    return response;
  },
};

