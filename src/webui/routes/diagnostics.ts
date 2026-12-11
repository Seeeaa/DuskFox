import type { Router } from '../http.ts';
import { sendAttachment, sendJson } from '../http.ts';
import type { WebuiContext } from '../context.ts';
import { collectDiagnostics } from '../diagnostics.ts';

/** Both paths inherit ConsoleServer's existing API authentication and allowlist. */
export function registerDiagnosticsRoutes(router: Router, context: WebuiContext): void {
  router.get('/api/diagnostics', async ({ res }) => {
    sendJson(res, 200, { ok: true, ...await collectDiagnostics(context) });
  });
  router.get('/api/diagnostics/export', async ({ res }) => {
    const report = { ok: true, ...await collectDiagnostics(context) };
    sendAttachment(res, `duskfox-diagnostics-${context.version}.json`, JSON.stringify(report, null, 2) + '\n');
  });
}
