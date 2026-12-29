import { pino } from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info"),
  base: { service: "shift-handover" },
  redact: { paths: ["req.headers", "res.headers", "*.apiKey", "*.ANTHROPIC_API_KEY"], remove: true },
});

export type Logger = typeof logger;
