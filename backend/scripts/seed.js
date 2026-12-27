// Usage: npm run seed   (creates/reuses the demo user and indexes data/samples for it)
import { ensureDemoUser } from "../src/auth.js";
import { config } from "../src/config.js";
import { seedSamples } from "../src/seed.js";
import { initStore } from "../src/store.js";

const store = await initStore();
const demo = await ensureDemoUser();
await seedSamples({ ownerId: demo.id });
console.log(`\nLog in as ${config.demoEmail} / ${config.demoPassword}`);
await store.close();
