import "dotenv/config";
import { app } from "./app";
import { prisma } from "./db";
import { attachMcpRoutes } from "./mcp";

attachMcpRoutes(app);

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
  console.log(`Twiggy Genie API listening on http://localhost:${port}`);
});

async function shutdown() {
  server.close();
  await prisma.$disconnect();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
