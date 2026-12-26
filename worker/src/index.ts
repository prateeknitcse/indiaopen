import { MatchRoom, type Env } from './matchRoom.ts';

export { MatchRoom };

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(req.url);
    if (url.pathname === '/') {
      return Response.json(
        {
          name: 'Krikbuzz Live API',
          runtime: 'cloudflare-workers-durable-objects',
          health: '/api/health',
          match: '/api/matches/demo',
          ws: '/ws?matchId=demo',
        },
        { headers: CORS_HEADERS },
      );
    }
    const matchId = url.searchParams.get('matchId') || 'demo';
    // Route all requests for the live match room to its single Durable Object instance.
    const roomName = url.pathname === '/ws' ? matchId : 'demo';
    const stub = env.MATCH_ROOM.getByName(roomName);
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
