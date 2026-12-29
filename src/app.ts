import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { parseRequest } from "./contract.js";
import { logger } from "./logger.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
    }
  }
}

const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-request-id");
  req.requestId = incoming && /^[\w.-]{1,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
};

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestId);

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.post("/handover", express.json({ limit: "1mb", type: () => true }), (req, res) => {
    const parsed = parseRequest(req.body);
    if (!parsed.ok) {
      logger.info(
        { event: "handover.rejected", requestId: req.requestId, status: 400, issues: parsed.issues.map((i) => i.path) },
        "request rejected",
      );
      res.status(400).json({ error: "invalid_request", message: "Request body failed validation.", issues: parsed.issues, requestId: req.requestId });
      return;
    }
    res.status(501).json({ error: "not_implemented", requestId: req.requestId });
  });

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
    logger.error({ event: "handover.error", requestId: req.requestId, err: { message: String((err as Error).message) } }, "unhandled error");
    res.status(500).json({ error: "internal_error", message: "Unexpected server error.", requestId: req.requestId });
  };
  app.use(errorHandler);
  return app;
}
