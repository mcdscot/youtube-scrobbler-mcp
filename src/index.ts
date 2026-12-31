import { extractAuthToken, verifySecret } from "./auth";
import { handleListenBrainzRequest } from "./listenbrainz";
import { handleMcpRequest } from "./mcp";
import { getNowPlayingHubStub, NowPlayingHub } from "./now-playing-hub";
import { renderVisualizerHtml } from "./visualizer";

export { NowPlayingHub };

const VISUALIZER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; base-uri 'none'; form-action 'none'";

function withSecurityHeaders(response: Response, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      // Unauthenticated liveness probe (leaks no user data)
      if (path === "/health" && request.method === "GET") {
        return withSecurityHeaders(
          Response.json({
            status: "ok",
            service: "music-scrobble-mcp",
          }),
        );
      }

      // Public kinetic lyrics visualizer page
      if (path === "/visualizer") {
        if (request.method !== "GET") {
          return withSecurityHeaders(
            Response.json({ error: "Method Not Allowed" }, { status: 405 }),
          );
        }
        return withSecurityHeaders(
          new Response(renderVisualizerHtml(), {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": VISUALIZER_CSP,
            },
          }),
        );
      }

      // Public read-only live Now Playing stream (WebSocket), snapshot (JSON), and current lyrics
      if (path === "/now-playing/ws") {
        if (request.method !== "GET") {
          return withSecurityHeaders(
            Response.json({ error: "Method Not Allowed" }, { status: 405 }),
          );
        }
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return withSecurityHeaders(
            Response.json({ error: "Expected Upgrade: websocket" }, { status: 426 }),
          );
        }
        // Return the 101 WebSocket upgrade response directly without wrapping
        return getNowPlayingHubStub(env).fetch(request);
      }

      if (path === "/now-playing/state" && request.method === "GET") {
        const snapshot = await getNowPlayingHubStub(env).getSnapshot();
        return withSecurityHeaders(Response.json(snapshot), {
          "Access-Control-Allow-Origin": "*",
        });
      }

      if (path === "/now-playing/lyrics" && request.method === "GET") {
        const lyrics = await getNowPlayingHubStub(env).getCurrentLyrics();
        return withSecurityHeaders(Response.json(lyrics), {
          "Access-Control-Allow-Origin": "*",
        });
      }

      // ListenBrainz-compatible ingest API (authenticated with SCROBBLE_TOKEN)
      if (path.startsWith("/1/")) {
        const lbResponse = await handleListenBrainzRequest(request, env);
        if (lbResponse) {
          return withSecurityHeaders(lbResponse);
        }
        return withSecurityHeaders(
          Response.json({ code: 404, error: "Not Found" }, { status: 404 }),
        );
      }

      // Read-only remote MCP endpoint at / (and /mcp alias), authenticated with separate MCP_TOKEN
      if (path === "/" || path === "/mcp") {
        const providedToken = extractAuthToken(request, "Bearer");
        const valid = await verifySecret(providedToken, env.MCP_TOKEN);

        if (!valid) {
          console.log(JSON.stringify({ event: "mcp_auth_failed", method: request.method }));
          return withSecurityHeaders(
            Response.json(
              { error: "Unauthorized" },
              {
                status: 401,
                headers: {
                  "WWW-Authenticate": 'Bearer realm="music-scrobble-mcp"',
                },
              },
            ),
          );
        }

        const mcpResponse = await handleMcpRequest(request, env);
        return withSecurityHeaders(mcpResponse);
      }

      return withSecurityHeaders(
        Response.json({ error: "Not Found" }, { status: 404 }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          event: "unhandled_error",
          method: request.method,
          path,
          error: message,
        }),
      );
      return withSecurityHeaders(
        Response.json({ error: "Internal server error" }, { status: 500 }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
