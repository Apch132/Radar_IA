import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Default path for worker functional health heartbeat (Docker healthcheck). */
export const DEFAULT_WORKER_HEALTH_PATH = "/tmp/radar-ia-worker-healthy";

/** Default path for bot functional health heartbeat (Docker healthcheck). */
export const DEFAULT_BOT_HEALTH_PATH = "/tmp/radar-ia-bot-healthy";

/**
 * Touch a heartbeat file with the current epoch ms.
 * Used by Docker HEALTHCHECK to detect stuck/dead processes.
 */
export function writeRuntimeHealthHeartbeat(
  path: string,
  now: Date = new Date(),
): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    // /tmp parents already exist in containers.
  }
  writeFileSync(path, String(now.getTime()), { encoding: "utf8" });
}
