import "dotenv/config";
import { app } from "./app";
import { prisma } from "./db";
import { startDeliveryReminderWorker } from "./deliveryReminders";
import { startOrderLifecycleWorker } from "./orderLifecycle";
import { attachMcpRoutes } from "./mcp";

attachMcpRoutes(app);
const stopDeliveryReminderWorker = startDeliveryReminderWorker();
const stopOrderLifecycleWorker = startOrderLifecycleWorker();

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
const server = app.listen(port, host, () => {
  console.log(`Twiggy Genie API listening on http://${host}:${port}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopDeliveryReminderWorker();
  stopOrderLifecycleWorker();
  const forceTimer = setTimeout(() => {
    console.error("Forced shutdown after timeout.");
    process.exit(1);
  }, 10_000);
  forceTimer.unref();
  try {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await prisma.$disconnect();
    clearTimeout(forceTimer);
  } catch (error) {
    console.error("Twiggy Genie shutdown failed.", error);
    clearTimeout(forceTimer);
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason instanceof Error ? reason.message : "Unknown reason");
});
