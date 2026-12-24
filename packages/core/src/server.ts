/**
 * Server factory with dual transport support (stdio + Streamable HTTP).
 *
 * Consolidates the transport setup pattern from CDEK and MoySklad
 * into a reusable factory. Includes graceful shutdown and health endpoint.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Logger } from "./logging.js";

export interface ServerConfig {
  name: string;
  version: string;
  /** Number of tools (shown in health endpoint) */
  toolCount?: number;
  logger?: Logger;
  /**
   * Служебные POST-обработчики `/internal/<имя>` (только HTTP-транспорт). Закрыты тем же
   * MCP_HTTP_SECRET (X-MCP-Secret), что и /mcp; без секрета в env — всегда 403. Обработчик
   * получает разобранное тело JSON и возвращает { status, body }. Пример: шлюз пишет свои
   * отказы в журнал аудита aprovodka (insider 10506).
   */
  internalRoutes?: Record<string, (body: unknown) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }>;
}

export interface HttpServerConfig {
  port: number;
  /**
   * CORS allowed origins. Default — deny-all (empty): no browser cross-origin
   * access. Pass explicit origins to opt in, or ["*"] for development only.
   * Note: non-browser MCP clients (Claude Desktop/Cursor) are unaffected by CORS.
   */
  corsOrigins?: string[];
}

/**
 * Starts the MCP server with stdio transport (default for Claude Desktop/Cursor).
 */
export async function startStdio(
  server: McpServer,
  config: ServerConfig,
): Promise<void> {
  const transport = new StdioServerTransport();
  setupGracefulShutdown(config.logger);
  await server.connect(transport);
  config.logger?.info("Server started (stdio)", {
    tools: config.toolCount,
  });
}

/**
 * Starts the MCP server with Streamable HTTP transport.
 * Includes CORS, health endpoint, session management.
 *
 * Возвращает слушающий `http.Server` — иначе транспорт нечем закрыть, и первый же
 * тест `/health` оставляет висящий сокет, который не даёт процессу завершиться.
 * Тип намеренно широкий (`{ close(cb) }`): express в этом пакете — optional
 * dependency и импортируется динамически, тянуть ради подписи `@types/express`
 * в обязательные незачем.
 */
export async function startHttp(
  createServer: () => McpServer,
  config: ServerConfig & HttpServerConfig,
): Promise<{ close(cb?: (err?: Error) => void): void }> {
  const { randomUUID } = await import("node:crypto");

  let StreamableHTTPServerTransport: any;
  let isInitializeRequest: any;
  let express: any;

  try {
    const sdkServer = await import(
      "@modelcontextprotocol/sdk/server/streamableHttp.js"
    );
    StreamableHTTPServerTransport = sdkServer.StreamableHTTPServerTransport;
    const types = await import("@modelcontextprotocol/sdk/types.js");
    isInitializeRequest = types.isInitializeRequest;
  } catch {
    throw new Error(
      "Failed to import StreamableHTTPServerTransport. Ensure @modelcontextprotocol/sdk >= 1.12.0",
    );
  }

  try {
    // express is an optional peer dependency — only needed for HTTP transport
    // @ts-expect-error express may not be installed
    express = (await import("express")).default;
  } catch {
    throw new Error(
      "express is required for HTTP transport. Install it: pnpm add express",
    );
  }

  const app = express();
  // Лимит тела: PATCH табличной части в сотни строк не влезает в дефолтные 100kb (раньше правилось патчем образа).
  app.use(express.json({ limit: process.env["HTTP_BODY_LIMIT"] || "10mb" }));

  // Общий секрет клиента (MCP_HTTP_SECRET): без заголовка X-MCP-Secret /mcp отвечает 401.
  // Нужен, когда за сервером стоит шлюз, который сам авторизует людей и передаёт личность в _meta:
  // без секрета любой, кто достучался до порта, представился бы кем угодно. /health — без секрета.
  const secret = (process.env["MCP_HTTP_SECRET"] ?? "").trim();
  if (secret) {
    const { timingSafeEqual } = await import("node:crypto");
    const want = Buffer.from(secret);
    app.use("/mcp", (req: any, res: any, next: any) => {
      const got = Buffer.from(String(req.headers["x-mcp-secret"] ?? ""));
      if (got.length === want.length && timingSafeEqual(got, want)) return next();
      res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
    });
  }

  // Служебные маршруты: только с секретом. Без MCP_HTTP_SECRET — закрыты (иначе любой с доступом к порту
  // писал бы в журнал от чужого имени).
  for (const [name, handler] of Object.entries(config.internalRoutes ?? {})) {
    app.post(`/internal/${name}`, async (req: any, res: any) => {
      if (!secret) return res.status(403).json({ ok: false, error: "MCP_HTTP_SECRET не задан — служебные маршруты закрыты" });
      const { timingSafeEqual } = await import("node:crypto");
      const want = Buffer.from(secret);
      const got = Buffer.from(String(req.headers["x-mcp-secret"] ?? ""));
      if (!(got.length === want.length && timingSafeEqual(got, want))) return res.status(401).json({ ok: false, error: "unauthorized" });
      try {
        const out = await handler(req.body);
        res.status(out.status).json(out.body);
      } catch (e) {
        res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  // CORS — default deny-all (empty allowlist). Opt in via corsOrigins.
  // "*" allows any origin (dev only); otherwise the request Origin is echoed
  // only if explicitly allow-listed, so unknown origins get no ACAO header
  // and browsers block them. Same-origin and non-browser clients are unaffected.
  const origins = config.corsOrigins ?? [];
  app.use((_req: any, res: any, next: any) => {
    const reqOrigin = _req.headers["origin"] as string | undefined;
    if (origins.includes("*")) {
      res.header("Access-Control-Allow-Origin", "*");
    } else if (reqOrigin && origins.includes(reqOrigin)) {
      res.header("Access-Control-Allow-Origin", reqOrigin);
      res.header("Vary", "Origin");
    }
    res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, mcp-session-id, x-mcp-secret",
    );
    if (_req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // Health endpoint
  app.get("/health", (_req: any, res: any) => {
    res.json({
      status: "ok",
      server: config.name,
      version: config.version,
      uptime: Math.round(process.uptime()),
      memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      tools: config.toolCount ?? 0,
    });
  });

  // Session management
  const transports: Record<string, any> = {};

  // MCP POST
  app.post("/mcp", async (req: any, res: any) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    try {
      if (sessionId && transports[sessionId]) {
        await transports[sessionId].handleRequest(req, res, req.body);
        return;
      }

      if (!sessionId && isInitializeRequest(req.body)) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            transports[sid] = transport;
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) delete transports[sid];
        };

        const server = createServer();
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: No valid session ID" },
        id: null,
      });
    } catch (error) {
      config.logger?.error("HTTP request error", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // MCP GET (SSE streams)
  app.get("/mcp", async (req: any, res: any) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      return res.status(400).send("Invalid or missing session ID");
    }
    await transports[sessionId].handleRequest(req, res);
  });

  // MCP DELETE (session termination)
  app.delete("/mcp", async (req: any, res: any) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      return res.status(400).send("Invalid or missing session ID");
    }
    await transports[sessionId].handleRequest(req, res);
  });

  const httpServer = app.listen(config.port, () => {
    config.logger?.info(`HTTP server listening`, {
      port: config.port,
      tools: config.toolCount,
    });
  });

  // Graceful shutdown for HTTP
  const shutdown = async (signal: string) => {
    config.logger?.info(`${signal} received, shutting down`);
    for (const sid of Object.keys(transports)) {
      await transports[sid].close();
      delete transports[sid];
    }
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return httpServer;
}

/**
 * Sets up graceful shutdown handlers for stdio mode.
 */
function setupGracefulShutdown(logger?: Logger): void {
  process.on("SIGINT", () => {
    logger?.info("SIGINT received, exiting");
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    logger?.info("SIGTERM received, exiting");
    process.exit(0);
  });
  process.on("unhandledRejection", (err) => {
    logger?.error("Unhandled rejection", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Detects transport mode from CLI args / env and runs the appropriate server.
 *
 * Usage in server entry points:
 * ```ts
 * runServer(createMyServer, { name: "my-mcp", version: "1.0.0", toolCount: 5 });
 * ```
 */
export async function runServer(
  createServer: () => McpServer,
  config: ServerConfig,
): Promise<void> {
  const useHttp =
    process.argv.includes("--http") || !!process.env.HTTP_PORT;

  if (useHttp) {
    const port = parseInt(process.env.HTTP_PORT ?? "3000", 10);
    await startHttp(createServer, { ...config, port });
  } else {
    const server = createServer();
    await startStdio(server, config);
  }
}
