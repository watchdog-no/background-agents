import { applyD1Migrations, env } from "cloudflare:test";
import { connectNoopProvider } from "./connected-providers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
await connectNoopProvider();
