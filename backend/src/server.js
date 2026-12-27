import dns from "node:dns";

dns.setServers(["8.8.8.8", "8.8.4.4"]);
import { ensureDemoUser } from "./auth.js";
import { createApp } from "./app.js";
import { config, validateConfig } from "./config.js";
import { seedSamples } from "./seed.js";
import { initStore } from "./store.js";

for (const w of validateConfig()) console.warn(`WARN: ${w}`);
const store = await initStore();
console.log(`Store: ${config.store}`);

if (config.seedOnStart) {
  const demo = await ensureDemoUser();
  await seedSamples({ ownerId: demo.id, quiet: true });
  console.log(`Demo user ready: ${config.demoEmail} (sample resumes loaded)`);
}

const server = createApp().listen(config.port, () => {
  console.log(`HireLens API on http://localhost:${config.port}`);
});

// Graceful shutdown: stop accepting requests, finish in-flight ones, close the DB connection.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    console.log(`${signal} received, shutting down`);
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
