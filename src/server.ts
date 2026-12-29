import { createApp } from "./app.js";
import { logger } from "./logger.js";

const port = Number(process.env.PORT ?? 8090);
const host = process.env.HOST ?? "127.0.0.1";

const server = createApp().listen(port, host, () => {
  logger.info({ event: "server.start", port, host, model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5" }, "listening");
});
// Model calls can take minutes; keep sockets open long enough for them.
server.requestTimeout = 300_000;

// On deploy, stop accepting connections and let in-flight generations finish (systemd waits up to
// TimeoutStopSec), instead of cutting a paid model call off mid-way.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    logger.info({ event: "server.stop", signal }, "draining");
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
