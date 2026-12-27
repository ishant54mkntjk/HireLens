// Vercel serverless entry point: every request is rewritten here (see vercel.json) and handled by Express.
import { createApp } from "../src/app.js";
import { validateConfig } from "../src/config.js";

for (const w of validateConfig()) console.warn(`WARN: ${w}`);

export default createApp();
