// Cloudflare Worker: forwards /v3/... requests to OpenAQ with your secret key and adds CORS headers.
// Setup: Cloudflare dashboard -> Workers & Pages -> Create -> Hello World -> Edit code -> paste this -> Deploy.
// Then Settings -> Variables and Secrets -> add secret  OPENAQ_KEY = your OpenAQ key.
const ALLOWED = ['https://meranjith28.github.io', 'http://localhost:8000', 'http://localhost:8765'];
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'access-control-allow-origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
      'access-control-allow-methods': 'GET, OPTIONS',
      'access-control-allow-headers': '*',
      'vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/v3/')) return new Response('not found', { status: 404, headers: cors });
    const r = await fetch('https://api.openaq.org' + u.pathname + u.search, { headers: { 'X-API-Key': env.OPENAQ_KEY } });
    return new Response(r.body, { status: r.status, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } });
  },
};
