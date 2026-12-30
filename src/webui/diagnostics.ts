import type { WebuiContext } from './context.ts';
import { capabilityMap } from '../driver/types.ts';
import { DRIVER_CODES } from '../driver/errors.ts';

const ERROR_CODES: readonly string[] = [
  ...Object.values(DRIVER_CODES), 'EVENT_GAP', 'MEDIA_BUSY', 'FILE_TOO_LARGE',
  'MEDIA_DOWNLOAD_TIMEOUT', 'FILE_ASSISTANT_DOWNLOAD_FAILED',
];
const COMPONENTS = ['driver', 'onebot', 'webui', 'media', 'notify', 'app', 'system', 'main', 'plugin'];

/** Export only known capability keys; never copy an arbitrary runtime/config object. */
function capabilitySnapshot(context: WebuiContext) {
  const actual = context.driver.capabilities;
  const known = capabilityMap({});
  const scalar = Object.fromEntries(Object.keys(known)
    .filter(key => typeof known[key as keyof typeof known] === 'boolean')
    .map(key => [key, actual[key as keyof typeof actual] === true]));
  const direction = (kind: 'send' | 'recv' | 'download') => Object.fromEntries(
    Object.keys(known[kind]).map(key => [key, (actual[kind] as Readonly<Record<string, boolean>>)[key] === true]),
  );
  const send = actual.send_contract;
  return {
    ...scalar, send: direction('send'), recv: direction('recv'), download: direction('download'),
    send_contract: send ? {
      version: send.version, deadline: send.deadline === true,
      account_provenance: send.account_provenance === true, error_semantics: send.error_semantics === true,
    } : null,
  };
}

/** A cached, read-only view: no QQ login, media fetch, Docker control or raw log export. */
export async function collectDiagnostics(context: WebuiContext) {
  const account = await context.driver.status();
  const runtime = context.driver.diagnostics?.() ?? null;
  const compatibility = context.driver.sendCompatibility?.();
  const connections = context.service.connections().map((connection, index) => ({
    index, kind: connection.kind, enabled: connection.enabled,
    status: connection.status, clients: connection.clients,
    ...(connection.delivery ? { delivery: { queued: connection.delivery.queued, sent: connection.delivery.sent,
      failed: connection.delivery.failed, dropped: connection.delivery.dropped, inFlight: connection.delivery.inFlight } } : {}),
  }));
  const recentErrors = context.logger.query({ level: 'warn', limit: 30 }).map(record => {
    const component = COMPONENTS.find(name => record.module === name || record.module.startsWith(name + ':')) ?? 'other';
    const code = ERROR_CODES.find(value => new RegExp(`\\b${value}\\b`).test(record.msg)) ?? 'UNCLASSIFIED';
    // Free-form messages may contain account numbers, paths, URLs or chat text.
    return { time: record.ts, level: record.level, component, code };
  });
  return {
    schema: 1,
    generatedAt: Date.now(),
    versions: { fox: context.version, node: process.version,
      bridge: runtime?.version ?? null, bridgeBuild: runtime?.buildVersion ?? null,
      qqClient: runtime?.qqClientVersion ?? null },
    runtime,
    services: {
      fox: { running: true, pid: process.pid, uptimeMs: Date.now() - context.startedAt },
      qq: { running: runtime?.reachable && runtime.pid !== null ? true : null,
        pid: runtime?.reachable ? runtime.pid : null },
      bridge: { reachable: account.bridgeReachable ?? null, observedAt: runtime?.observedAt ?? null },
      account: { authorized: account.sessionState === 'authorized', state: account.sessionState ?? 'unknown' },
      messages: { ready: account.messageReady ?? null, online: account.online },
      onebot: { connections },
      containers: { fox: 'unobserved', qq: 'unobserved', inspect: 'deploy/linux/manage.sh status' },
    },
    sendCompatibility: compatibility ? {
      state: compatibility.state, requiredVersion: compatibility.requiredVersion,
      runtimeVersion: compatibility.runtimeVersion,
    } : null,
    capabilities: capabilitySnapshot(context),
    recentErrors,
  };
}
