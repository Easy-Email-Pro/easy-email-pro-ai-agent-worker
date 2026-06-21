import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "./env";

export function getRuntimeEnv(): Env {
  try {
    return getCloudflareContext().env as Env;
  } catch {
    return {
      AI_IMAGE_MODEL: process.env.AI_IMAGE_MODEL,
      AI_IMAGE_QUALITY: process.env.AI_IMAGE_QUALITY,
      AI_TEXT_MODEL: process.env.AI_TEXT_MODEL,
      CLOUDFLARE_AI_GATEWAY_BASE_URL:
        process.env.CLOUDFLARE_AI_GATEWAY_BASE_URL,
      CF_TOKEN: process.env.CF_TOKEN,
    };
  }
}
