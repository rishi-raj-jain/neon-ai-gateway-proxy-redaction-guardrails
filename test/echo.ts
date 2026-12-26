// Test only: returns the path and JSON body it receives as plain text, so you can see
// what the proxy sends upstream. It never returns the request headers. Decisions requests
// go on to the gateway with this function's own injected token, so the module can still call Jev.
export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/typesafe/')) {
      return fetch(`${process.env.NEON_AI_GATEWAY_BASE_URL}${pathname}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${process.env.NEON_AI_GATEWAY_TOKEN}`,
          'content-type': 'application/json',
        },
        body: await request.text(),
      });
    }
    const body = await request.json().catch(() => null);
    return new Response(JSON.stringify({ path: pathname, body }, null, 2) + '\n', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
