// Preloaded by scripts/test-pg.mjs: every import of src/store.ts gets the PostgreSQL store.
import { registerHooks } from "node:module";

const shim = new URL("./store-shim.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    const parent = context.parentURL ?? "";
    const redirect = found.url.endsWith("/src/store.ts") && parent !== shim && !parent.endsWith("/src/pg-store.ts");
    return redirect ? { ...found, url: shim } : found;
  },
});
