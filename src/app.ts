import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { z } from "zod";
import { parseRequest, requestSchema } from "./contract.js";
import { DailyBudget, LruCache } from "./cache.js";
import { BudgetExceededError, generateHandover, type HandoverDeps } from "./handover.js";
import { AnthropicGenerator, GenerationError, type ThreadGenerator } from "./llm/client.js";
import { FakeGenerator } from "./llm/fake.js";
import { logger } from "./logger.js";
import { availableMornings } from "./sources.js";
import { parseDate } from "./time.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
    }
  }
}

export interface AppOptions {
  generator?: ThreadGenerator;
  cache?: boolean;
  cacheFile?: string;
  maxUncachedPerIpPerDay?: number;
  maxUncachedPerDay?: number;
  rateLimitPerMinute?: number;
}

const root = fileURLToPath(new URL("..", import.meta.url));

export function defaultGenerator(): ThreadGenerator {
  if (process.env.HANDOVER_GENERATOR === "fake") {
    if (process.env.NODE_ENV === "production") throw new Error("HANDOVER_GENERATOR=fake is refused in production");
    logger.warn({ event: "server.fake_generator" }, "using the fake generator (tests only)");
    return new FakeGenerator();
  }
  return new AnthropicGenerator();
}

function loadSample() {
  const events = JSON.parse(readFileSync(`${root}data/events.json`, "utf8")) as { hotel: unknown; events: unknown[] };
  const proseText = readFileSync(`${root}data/night-logs.md`, "utf8");
  return { hotel: events.hotel, events: events.events, proseText };
}

const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-request-id");
  req.requestId = incoming && /^[\w.-]{1,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
};

const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
};

const morningsSchema = requestSchema.pick({ hotel: true, events: true, proseText: true });

export function createApp(options: AppOptions = {}) {
  const deps: HandoverDeps = {
    generator: options.generator ?? defaultGenerator(),
    cache: (options.cache ?? process.env.CACHE !== "off") ? new LruCache(100, undefined, options.cacheFile ?? process.env.CACHE_FILE) : null,
    budget: new DailyBudget(
      options.maxUncachedPerDay ?? Number(process.env.MAX_UNCACHED_PER_DAY ?? 25),
      options.maxUncachedPerIpPerDay ?? Number(process.env.MAX_UNCACHED_PER_IP_PER_DAY ?? 6),
    ),
    inflight: new Map(),
  };
  const sample = loadSample();

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use(requestId);
  app.use(securityHeaders);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      customProps: (req) => ({ requestId: (req as express.Request).requestId }),
      serializers: {
        req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      autoLogging: { ignore: (req) => req.url === "/healthz" || !req.url?.startsWith("/handover") },
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, model: deps.generator.model });
  });

  // Serves the sample as a ready-made POST /handover body, for the UI and for curl.
  app.get("/api/sample", (req, res) => {
    const requested = typeof req.query.morningDate === "string" ? req.query.morningDate : undefined;
    if (requested !== undefined && !parseDate(requested)) {
      res.status(400).json({ error: "invalid_request", message: "morningDate must be a valid calendar date YYYY-MM-DD.", requestId: req.requestId });
      return;
    }
    const parsed = morningsSchema.safeParse(sample);
    const morningDate = requested ?? (parsed.success ? availableMornings(parsed.data, "2026-05-30")[0] : undefined) ?? "2026-05-30";
    res.json({ ...sample, morningDate });
  });

  // Only application/json is parsed: a cross-site "simple" text/plain POST gets no body and a 400.
  const json = express.json({ limit: "1mb" });

  const cheapLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({ error: "rate_limited", message: "Too many requests; try again in a minute.", requestId: req.requestId });
    },
  });

  app.post("/api/mornings", cheapLimiter, json, (req, res) => {
    const parsed = morningsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid_request",
        message: "Body must contain hotel, events and proseText.",
        issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
        requestId: req.requestId,
      });
      return;
    }
    const reference = typeof req.query.reference === "string" && parseDate(req.query.reference) ? req.query.reference : new Date().toISOString().slice(0, 10);
    res.json({ mornings: availableMornings(parsed.data, reference) });
  });

  const limiter = rateLimit({
    windowMs: 60_000,
    limit: options.rateLimitPerMinute ?? Number(process.env.RATE_LIMIT_PER_MIN ?? 10),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({ error: "rate_limited", message: "Too many requests; try again in a minute.", requestId: req.requestId });
    },
  });

  app.post("/handover", limiter, json, async (req, res, next) => {
    const body = req.body as { hotel?: { id?: unknown }; morningDate?: unknown } | undefined;
    const log = logger.child({
      requestId: req.requestId,
      hotelId: typeof body?.hotel?.id === "string" ? body.hotel.id.slice(0, 64) : undefined,
      morningDate: typeof body?.morningDate === "string" ? body.morningDate.slice(0, 32) : undefined,
    });
    const parsed = parseRequest(req.body);
    if (!parsed.ok) {
      log.info({ event: "handover.rejected", status: 400, issues: parsed.issues.map((i) => i.path) }, "request rejected");
      res.status(400).json({ error: "invalid_request", message: "Request body failed validation.", issues: parsed.issues, requestId: req.requestId });
      return;
    }
    try {
      const handover = await generateHandover(parsed.request, deps, {
        requestId: req.requestId,
        // An explicit opt-in, not Cache-Control: browsers send "no-cache" on their own (DevTools
        // "Disable cache", request interception), which would turn page views into paid runs.
        bypassCache: req.get("x-handover-fresh") === "1",
        inputWarnings: parsed.warnings,
        log,
        clientIp: req.ip,
      });
      res.json(handover);
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        res.status(503).json({ error: "generation_unavailable", message: "Daily generation budget reached; cached handovers still work.", requestId: req.requestId });
        return;
      }
      if (err instanceof GenerationError) {
        log.error({ event: "handover.failed", kind: err.kind, status: 502 }, "generation failed");
        res.status(502).json({
          error: "generation_failed",
          message: "The handover could not be generated. Retry, or read the source entries directly.",
          kind: err.kind,
          requestId: req.requestId,
        });
        return;
      }
      next(err);
    }
  });

  app.use(express.static(`${root}public`, { index: "index.html", maxAge: 0 }));

  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    const type = (err as { type?: string }).type;
    if (type === "entity.parse.failed") {
      res.status(400).json({ error: "invalid_json", message: "Body is not valid JSON.", requestId: req.requestId });
      return;
    }
    if (type === "entity.too.large") {
      res.status(413).json({ error: "payload_too_large", message: "Body exceeds 1 MB.", requestId: req.requestId });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "invalid_request", message: "Request body failed validation.", requestId: req.requestId });
      return;
    }
    logger.error({ event: "handover.error", requestId: req.requestId, err: { name: (err as Error).name, message: String((err as Error).message) } }, "unhandled error");
    res.status(500).json({ error: "internal_error", message: "Unexpected server error.", requestId: req.requestId });
  };
  app.use(errorHandler);
  return app;
}
