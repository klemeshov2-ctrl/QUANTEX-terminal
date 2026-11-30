import { test } from "vitest";

/**
 * Мост совместимости Vitest и прямого запуска через tsx:
 * - под Vitest регистрирует полноценный test(name, fn);
 * - при прямом запуске `npx tsx tests/...` исполняет сценарий напрямую.
 */
export function registerSuite(name: string, fn: () => void | Promise<void>): void {
  const isVitest = Boolean(process.env.VITEST || (globalThis as any).__vitest_worker__);
  if (isVitest) {
    test(name, async () => {
      await fn();
    });
  } else {
    Promise.resolve(fn()).catch(err => {
      console.error(`❌ SUITE FAILED [${name}]:`, err);
      process.exit(1);
    });
  }
}
