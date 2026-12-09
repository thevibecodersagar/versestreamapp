const GITHUB_RAW_BASE =
  'https://github.com/vibecoder-sagar/versestreamapp/raw/main';
const GITHUB_LATEST_APK =
  'https://github.com/vibecoder-sagar/versestreamapp/raw/main/downloads/VerseStream%20Apk/VerseStream.apk';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cleanPath = url.pathname.replace(/\/+$/, '');

    // Direct TV Downloader & universal short links — always redirect to latest release APK
    if (cleanPath === '/apk' || cleanPath === '/tv') {
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(
          fetch('https://countapi.mileshilliard.com/api/v1/hit/versestream_v1_universal').catch(() => {})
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

    // Serve all static assets (HTML, CSS, JS, images, update.json, sitemap.xml)
    const response = await env.ASSETS.fetch(request);

    // Clean URL fallback (/terms-of-use -> /terms-of-use.html)
    if (response.status === 404 && !url.pathname.includes('.')) {
      const cleanUrl = new URL(request.url);
      cleanUrl.pathname = `${url.pathname.replace(/\/$/, '')}.html`;
      const cleanResp = await env.ASSETS.fetch(new Request(cleanUrl, request));
      if (cleanResp.status !== 404) {
        return cleanResp;
      }
    }

    return response;
  },
};

