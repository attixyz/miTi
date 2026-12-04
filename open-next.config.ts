import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Default configuration. miTi is almost entirely client-side and does not use
// ISR / revalidateTag, so no incremental/tag cache overrides are needed here.
// If you later add `revalidatePath`/`revalidateTag`, wire an R2-backed cache per
// https://opennext.js.org/cloudflare/caching.
export default defineCloudflareConfig();
