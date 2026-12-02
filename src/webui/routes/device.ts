import type { DeviceManager } from '../../driver/types.ts';
import { BridgeHttpError } from '../../driver/bridge/transport.ts';
import type { WebuiContext } from '../context.ts';
import { HttpError, sendJson, type RequestContext, type Router } from '../http.ts';

function stringField(body: Record<string, unknown>, key: string, code: string): string {
  const value = body[key];
  if (typeof value !== 'string') throw new HttpError(400, `字段 ${key} 必须是字符串`, code);
  return value;
}

/** Console authentication is applied by ConsoleServer before these routes. */
export function registerDeviceRoutes(router: Router, context: WebuiContext): void {
  const handle = (operation: (device: DeviceManager, request: RequestContext) => Promise<unknown>, status = 200) =>
    async (request: RequestContext): Promise<void> => {
      const device = context.device;
      if (!device) throw new HttpError(501, '当前驱动不支持设备标识管理', 'DEVICE_UNSUPPORTED');
      try {
        const result = await operation(device, request);
        sendJson(request.res, status, { ok: true, ...(result as Record<string, unknown>) });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        context.logger.error('device', error instanceof Error ? error.stack || error.message : String(error));
        if (error instanceof BridgeHttpError) {
          sendJson(request.res, error.statusCode, {
            ok: false, error: error.remoteMessage || error.message,
            code: error.code || 'DEVICE_IO_ERROR', ...error.details
          });
          return;
        }
        throw error;
      }
    };
  router.get('/api/device', handle(device => device.status()));
  router.post('/api/device/preview', handle(async (device, request) =>
    device.preview(stringField(await request.body(), 'mac', 'MAC_INVALID'))));
  router.post('/api/device/random', handle(device => device.random()));
  router.put('/api/device/mac', handle(async (device, request) =>
    device.save(stringField(await request.body(), 'mac', 'MAC_INVALID'))));
  router.delete('/api/device/mac', handle(device => device.remove()));
  router.get('/api/device/backups', handle(device => device.backups()));
  router.post('/api/device/backups', handle(device => device.backup()));
  router.post('/api/device/restore', handle(async (device, request) =>
    device.restore(stringField(await request.body(), 'name', 'BACKUP_NAME_INVALID'))));
  router.post('/api/device/restart', handle(device => device.restart(), 202));
}
