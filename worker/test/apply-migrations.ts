/**
 * Global Vitest setup executed inside `workerd` before each test suite to apply D1 migrations.
 */

import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import type { Env as AppEnv } from "../src/types";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
