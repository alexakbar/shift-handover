import { createApp } from "./app.js";
import { logger } from "./logger.js";

const port = Number(process.env.PORT ?? 8090);
const host = process.env.HOST ?? "127.0.0.1";

createApp().listen(port, host, () => {
  logger.info({ event: "server.start", port, host }, "listening");
});
