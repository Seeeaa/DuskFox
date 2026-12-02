'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, createHash } = require('node:crypto');

const MAC = /^[0-9a-f]{2}(-[0-9a-f]{2}){5}$/;
const BACKUP = /^machine-info\.bak\.(\d{13})-[0-9a-f]{8}$/;

class DeviceError extends Error {
  constructor(statusCode, code, message, details = {}, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DeviceError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function normalizeMac(value) {
  const mac = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!MAC.test(mac)) throw new DeviceError(400, 'MAC_INVALID', 'MAC 必须为 xx-xx-xx-xx-xx-xx 格式');
  return mac;
}

function rot13(value) {
  return value.replace(/[a-zA-Z]/g, char => String.fromCharCode(
    char.charCodeAt(0) + (char.toLowerCase() <= 'm' ? 13 : -13),
  ));
}

function decodeMachineInfo(data) {
  if (data.length !== 21 || data.readUInt32BE(0) !== 17 || data.subarray(4).some(byte => byte > 127)) {
    throw new DeviceError(409, 'MACHINE_INFO_INVALID', 'machine-info 必须为长度头 17 和 17 字节 ASCII 载荷');
  }
  const mac = rot13(data.subarray(4).toString('ascii')).toLowerCase();
  if (!MAC.test(mac)) throw new DeviceError(409, 'MACHINE_INFO_INVALID', 'machine-info 的 MAC 载荷无效');
  return mac;
}

function encodeMachineInfo(mac) {
  const result = Buffer.alloc(21);
  result.writeUInt32BE(17, 0);
  result.write(rot13(normalizeMac(mac)), 4, 'ascii');
  return result;
}

class DeviceDomain {
  constructor(ctx) {
    const options = ctx.options.device || {};
    this.fs = options.fs || fs;
    this.env = options.env || process.env;
    this.platform = options.platform || process.platform;
    this.root = this.env.QQ_DATA_DIR?.trim() || path.join(os.homedir(), '.config', 'QQ');
    this.file = path.join(this.root, 'global', 'nt_data', 'msf', 'machine-info');
    this.machineIdPath = options.machineIdPath || '/etc/machine-id';
    this.exit = options.exit || (code => process.exit(code));
    this.logger = options.logger || console;
    this.busy = false;
    this.restarting = false;
  }

  capabilities() {
    const read = this.platform === 'linux';
    return {
      read, write: read && this.env.QQ_BRIDGE_DEVICE_WRITE === '1',
      restart: read && this.env.QQ_BRIDGE_SUPERVISED === '1'
    };
  }

  assertRead() {
    if (!this.capabilities().read) throw new DeviceError(501, 'DEVICE_UNSUPPORTED', '当前运行时不支持 Linux 设备标识管理');
  }

  async directory(create = false) {
    this.assertRead();
    if (!path.isAbsolute(this.root)) throw new Error('QQ_DATA_DIR 必须为 QQ 数据根目录的绝对路径');
    const parts = [this.root, 'global', 'nt_data', 'msf'];
    let current = parts[0];
    for (let index = 0; index < parts.length; index++) {
      if (index) current = path.join(current, parts[index]);
      let info;
      try { info = await this.fs.lstat(current); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) return false;
        if (!index) throw new Error('QQ 数据根目录不存在：' + this.root);
        try { await this.fs.mkdir(current, { mode: 0o700 }); }
        catch (failure) { if (failure.code !== 'EEXIST') throw failure; }
        info = await this.fs.lstat(current);
      }
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('设备目录不是普通目录：' + current);
    }
    return true;
  }

  async readFile(file) {
    const info = await this.fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('设备文件不是普通文件：' + path.basename(file));
    const handle = await this.fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try { return await handle.readFile(); }
    finally { await handle.close(); }
  }

  async readTarget() {
    if (!await this.directory()) return null;
    try { return await this.readFile(this.file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async guid(mac) {
    let machineId;
    try { machineId = (await this.fs.readFile(this.machineIdPath, 'utf8')).trim() || null; }
    catch (error) { if (error.code !== 'ENOENT') throw error; machineId = null; }
    return {
      mac, machineId, guid: mac ? createHash('md5').update((machineId || '') + mac).digest('hex') : null,
      guidBasis: mac ? machineId ? 'machine-id' : 'empty-machine-id' : null
    };
  }

  async run(operation, action) {
    this.assertRead();
    try { return await action(); }
    catch (error) {
      if (error instanceof DeviceError) throw error;
      throw new DeviceError(500, 'DEVICE_IO_ERROR', error.message || String(error), { operation }, error);
    }
  }

  async modify(operation, action, restart = false) {
    return this.run(operation, async () => {
      if (this.busy || this.restarting) throw new DeviceError(409, 'DEVICE_BUSY', '设备修改或重启正在执行');
      if (restart ? !this.capabilities().restart : !this.capabilities().write) {
        throw restart ? new DeviceError(501, 'RESTART_UNSUPPORTED', '部署未启用 QQ_BRIDGE_SUPERVISED=1')
          : new DeviceError(403, 'DEVICE_WRITE_DISABLED', '设备写入未启用 QQ_BRIDGE_DEVICE_WRITE=1');
      }
      this.busy = true;
      try { return await action(); }
      finally { this.busy = false; }
    });
  }

  async status() {
    return this.run('read', async () => {
      const data = await this.readTarget();
      let mac = null, machineInfoError = null;
      if (data !== null) {
        try { mac = decodeMachineInfo(data); }
        catch (error) {
          if (!(error instanceof DeviceError)) throw error;
          machineInfoError = { code: error.code, message: error.message };
        }
      }
      return {
        platform: this.platform, machineInfoPath: this.file, exists: data !== null,
        ...await this.guid(mac), machineInfoError, machineIdSource: this.machineIdPath, capabilities: this.capabilities()
      };
    });
  }

  preview(mac) { return this.run('preview', () => this.guid(normalizeMac(mac))); }
  random() {
    return this.run('random', () => {
      const bytes = randomBytes(6);
      bytes[0] = (bytes[0] | 2) & 0xfe;
      return this.guid([...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('-'));
    });
  }

  async writeExclusive(file, data) {
    const handle = await this.fs.open(file, 'wx', 0o600);
    let complete = false;
    try { await handle.writeFile(data); await handle.sync(); complete = true; }
    finally {
      try { await handle.close(); }
      finally { if (!complete) await this.removeTemporary(file); }
    }
  }

  async removeTemporary(file) {
    try { await this.fs.unlink(file); }
    catch (error) { if (error.code !== 'ENOENT') this.logger.warn('[device] 临时文件清理失败：', error); }
  }

  async atomicWrite(data) {
    const temporary = this.file + '.tmp-' + randomBytes(8).toString('hex');
    try {
      await this.writeExclusive(temporary, data);
      // Reject a link introduced since the initial read as well.
      await this.readTarget();
      await this.fs.rename(temporary, this.file);
    } finally { await this.removeTemporary(temporary); }
  }

  async backupRaw(data) {
    const name = 'machine-info.bak.' + Date.now() + '-' + randomBytes(4).toString('hex');
    await this.writeExclusive(path.join(path.dirname(this.file), name), data);
    return {
      name, createdAt: new Date(Number(BACKUP.exec(name)[1])).toISOString(), size: data.length,
      valid: this.valid(data)
    };
  }

  valid(data) { try { decodeMachineInfo(data); return true; } catch { return false; } }

  async list() {
    if (!await this.directory()) return [];
    const items = [];
    for (const entry of await this.fs.readdir(path.dirname(this.file), { withFileTypes: true })) {
      const match = BACKUP.exec(entry.name);
      if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
      const file = path.join(path.dirname(this.file), entry.name);
      try {
        const data = await this.readFile(file);
        items.push({
          name: entry.name, createdAt: new Date(Number(match[1])).toISOString(),
          size: data.length, valid: this.valid(data)
        });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
  }

  backups() { return this.run('list-backups', async () => ({ items: await this.list() })); }

  async prune(keep) {
    try {
      const items = await this.list();
      const retained = new Set(keep ? [keep] : []);
      for (const item of items) { if (retained.size < 10) retained.add(item.name); }
      for (const item of items) {
        if (!retained.has(item.name)) await this.fs.unlink(path.join(path.dirname(this.file), item.name));
      }
    } catch (error) { this.logger.warn('[device] 备份保留清理失败：', error); }
  }

  async replace(data, original, backup, operation) {
    await this.atomicWrite(data);
    try {
      const readback = await this.readTarget();
      if (readback === null || !readback.equals(data)) throw new Error('machine-info 读回内容不一致');
    } catch (error) {
      try {
        if (original !== null) {
          const restore = await this.readFile(path.join(path.dirname(this.file), backup));
          if (!restore.equals(original)) throw new Error('回退备份与原始内容不一致');
          await this.atomicWrite(restore);
          if (!(await this.readTarget())?.equals(original)) throw new Error('回退后读回内容不一致');
        } else {
          try { await this.fs.unlink(this.file); }
          catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
          if (await this.readTarget() !== null) throw new Error('回退未能移除本次创建的文件');
        }
      } catch (rollback) {
        throw new DeviceError(500, 'DEVICE_ROLLBACK_FAILED', '设备文件读回失败且回退失败', {
          operation, rolledBack: false, backup, reason: error.message, rollbackError: rollback.message,
        }, rollback);
      }
      throw new DeviceError(500, 'DEVICE_READBACK_MISMATCH', '设备文件读回失败，已回退', {
        operation, rolledBack: true, backup, reason: error.message,
      }, error);
    }
  }

  save(value) {
    return this.modify('save', async () => {
      const mac = normalizeMac(value);
      const { guid, guidBasis } = await this.guid(mac);
      const result = { mac, guid, guidBasis };
      await this.directory(true);
      const original = await this.readTarget();
      if (original !== null && this.valid(original) && decodeMachineInfo(original) === mac) {
        return { ...result, changed: false, backup: null, restartRequired: false };
      }
      const backup = original === null ? null : (await this.backupRaw(original)).name;
      await this.replace(encodeMachineInfo(mac), original, backup, 'save');
      await this.prune(backup);
      return { ...result, changed: true, backup, restartRequired: true };
    });
  }

  remove() {
    return this.modify('delete', async () => {
      const original = await this.readTarget();
      if (original === null) return { removed: false, backup: null, restartRequired: false };
      const backup = (await this.backupRaw(original)).name;
      await this.fs.unlink(this.file);
      await this.prune(backup);
      return { removed: true, backup, restartRequired: true };
    });
  }

  backup() {
    return this.modify('backup', async () => {
      const original = await this.readTarget();
      if (original === null) throw new DeviceError(404, 'MACHINE_INFO_NOT_FOUND', 'machine-info 不存在');
      const result = await this.backupRaw(original);
      await this.prune(result.name);
      return result;
    });
  }

  restore(name) {
    return this.modify('restore', async () => {
      if (typeof name !== 'string' || !BACKUP.test(name)) throw new DeviceError(400, 'BACKUP_NAME_INVALID', '备份名格式无效');
      const item = (await this.list()).find(item => item.name === name);
      if (!item) throw new DeviceError(404, 'BACKUP_NOT_FOUND', '指定备份不存在');
      const data = await this.readFile(path.join(path.dirname(this.file), name));
      if (!this.valid(data)) throw new DeviceError(409, 'BACKUP_INVALID', '备份的 machine-info 格式无效');
      const mac = decodeMachineInfo(data);
      const { guid, guidBasis } = await this.guid(mac);
      const result = { mac, guid, guidBasis };
      const original = await this.readTarget();
      const backup = original === null ? null : (await this.backupRaw(original)).name;
      await this.replace(data, original, backup, 'restore');
      // The source is no longer in use once replacement and readback have completed.
      await this.prune(backup);
      return { ...result, restored: true, backup, restartRequired: true };
    });
  }

  restart() {
    return this.modify('restart', async () => {
      this.restarting = true;
      return { accepted: true };
    }, true);
  }

  finishRestart() { if (this.restarting) return this.exit(0); }
}

module.exports = { DeviceDomain, DeviceError, normalizeMac, encodeMachineInfo, decodeMachineInfo };
