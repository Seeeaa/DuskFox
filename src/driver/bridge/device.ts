import type {
  DeviceCapabilities, DeviceManager, DeviceStatus, DevicePreview, DeviceSaved,
  DeviceRemoved, DeviceRestored, DeviceBackup
} from '../types.ts';
import type { RuntimeState } from '../runtime-state.ts';
import { BridgeHttpError, type BridgeTransport } from './transport.ts';

const UNSUPPORTED: DeviceCapabilities = Object.freeze({ read: false, write: false, restart: false });

export class BridgeDevice implements DeviceManager {
  readonly state: RuntimeState;
  readonly transport: BridgeTransport;
  constructor(state: RuntimeState, transport: BridgeTransport) {
    this.state = state;
    this.transport = transport;
  }

  get capabilities(): DeviceCapabilities { return this.state.caps.device ?? UNSUPPORTED; }

  #request<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
    if (!this.capabilities.read) {
      return Promise.reject(new BridgeHttpError(501, '当前 bridge 未提供设备管理能力', 'DEVICE_UNSUPPORTED'));
    }
    return this.transport.request<T>('/api/device' + path, method, body);
  }

  status(): Promise<DeviceStatus> { return this.#request(''); }
  preview(mac: string): Promise<DevicePreview> { return this.#request('/preview', 'POST', { mac }); }
  random(): Promise<DevicePreview> { return this.#request('/random', 'POST', {}); }
  save(mac: string): Promise<DeviceSaved> { return this.#request('/mac', 'PUT', { mac }); }
  remove(): Promise<DeviceRemoved> { return this.#request('/mac', 'DELETE'); }
  backups(): Promise<{ items: DeviceBackup[] }> { return this.#request('/backups'); }
  backup(): Promise<DeviceBackup> { return this.#request('/backups', 'POST', {}); }
  restore(name: string): Promise<DeviceRestored> { return this.#request('/restore', 'POST', { name }); }
  restart(): Promise<{ accepted: true }> { return this.#request('/restart', 'POST', {}); }
}
