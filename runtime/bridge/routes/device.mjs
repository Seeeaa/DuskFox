import { DeviceError } from '../kernel/device.cjs';

export function createDeviceRoutes({ kernel, logger }) {
  const route = (method, select) => async ({ body, send }) => {
    try {
      if (kernel.mode !== 'native' || typeof kernel[method] !== 'function') {
        throw new DeviceError(501, 'DEVICE_UNSUPPORTED', '当前运行时不支持设备标识管理');
      }
      const result = await kernel[method](select?.(body));
      if (method === 'deviceRestart') {
        return send(202, result, () => kernel.finishDeviceRestart());
      }
      return send(200, result);
    } catch (error) {
      logger.error?.('[device] ' + method + ' failed:', error);
      return send(error instanceof DeviceError ? error.statusCode : 500, {
        error: error.message || String(error), code: error instanceof DeviceError ? error.code : 'DEVICE_IO_ERROR',
        ...(error instanceof DeviceError ? error.details : { operation: method }),
      });
    }
  };
  return new Map([
    ['GET /api/device', route('deviceStatus')],
    ['POST /api/device/preview', route('devicePreview', body => body?.mac)],
    ['POST /api/device/random', route('deviceRandom')],
    ['PUT /api/device/mac', route('deviceSave', body => body?.mac)],
    ['DELETE /api/device/mac', route('deviceRemove')],
    ['GET /api/device/backups', route('deviceBackups')],
    ['POST /api/device/backups', route('deviceBackup')],
    ['POST /api/device/restore', route('deviceRestore', body => body?.name)],
    ['POST /api/device/restart', route('deviceRestart')],
  ]);
}
