const GITHUB_RAW_BASE =
  'https://github.com/thevibecodersagar/versestreamapp/raw/main';
const GITHUB_LATEST_APK =
  'https://github.com/thevibecodersagar/versestreamapp/releases/latest/download/VerseStream.apk';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cleanPath = url.pathname.replace(/\/+$/, '');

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

