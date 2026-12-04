// Keep the draft and any in-flight request across account-page repaints.
let controller;
export function mountDevicePanel(root, api, escape) {
  controller ??= createPanel(api, escape);
  controller.mount(root);
}

function describeError(error) {
  const details = error.details || {};
  return [
    [details.code, error.message].filter(Boolean).join(' · '),
    details.reason,
    details.rolledBack === true ? '已回退' : details.rolledBack === false ? '回退失败' : '',
    details.rollbackError,
    details.backup && '保留的备份：' + details.backup
  ].filter(Boolean).join('；');
}

function basis(value) {
  if (value === 'machine-id') return '本机 machine-id';
  if (value === 'empty-machine-id') return 'machine-id 缺失或为空，按空字符串计算';
  return value;
}

function normalizeStatus(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const caps = data.capabilities && typeof data.capabilities === 'object' ? data.capabilities : {};
  return { ...data, capabilities: { read: !!caps.read, write: !!caps.write, restart: !!caps.restart } };
}

function createPanel(api, escape) {
  let root, status, preview, items, busy = '', draft = null;
  let readError = '', listError = '', message = '', actionError = '';
  let restartPending = false, checks = 0, timer;
  const base = '/api/device';

  function button(action, label, enabled = true, name = '') {
    return '<button type="button" class="btn ' + (action === 'save' ? '' : 'g ') +
      's" data-device="' + action + '"' + (name ? ' data-name="' + escape(name) + '"' : '') +
      (busy || !enabled ? ' disabled' : '') + '>' + label + '</button>';
  }
  function field(label, value) {
    return '<dt>' + label + '</dt><dd class="mono">' + escape(value ?? '—') + '</dd>';
  }
  function note(text) {
    return text ? '<div class="note" role="status">' + escape(text) + '</div>' : '';
  }
  function deviceInfo() {
    const caps = status.capabilities;
    return '<dl class="kv">' +
      field('设备文件', status.machineInfoPath) +
      field('文件状态', status.machineInfoError ? '损坏' : status.exists ? '存在' : '不存在') +
      field('磁盘 MAC', status.mac) + field('磁盘参考 GUID', status.guid) +
      field('GUID 计算依据', basis(status.guidBasis)) +
      field('machine-id', status.machineId) + field('machine-id 来源', status.machineIdSource) +
      field('运行平台', status.platform) +
      field('设备权限', [caps.read ? '可读取' : '读取关闭', caps.write ? '可写入' : '写入关闭',
        caps.restart ? '可重启' : '重启关闭'].join(' · ')) + '</dl>' +
      note(status.machineInfoError && [status.machineInfoError.code, status.machineInfoError.message].join(' · ')) +
      '<p class="device-caption">参考 GUID 由后端按 machine-id 和 MAC 计算。当前 QQ 会话的活动 GUID 未提供。</p>';
  }
  function editor() {
    const { read, write } = status.capabilities;
    return '<div class="device-group"><h3>编辑设备标识</h3>' +
      '<label class="fld"><span>待保存的 MAC</span><input class="mono" data-device-mac autocomplete="off" ' +
      'spellcheck="false" placeholder="xx-xx-xx-xx-xx-xx" value="' + escape(draft ?? status.mac ?? '') +
      '"' + (!read || busy ? ' disabled' : '') + '></label><div class="row">' +
      button('preview', '预览 GUID', read) + button('random', '随机 MAC', read) +
      button('save', '保存 MAC', write) + button('delete', '删除设备文件', write && status.exists) + '</div>' +
      '<div data-device-preview>' + (preview ? '<dl class="kv">' + field('预览 MAC', preview.mac) +
        field('预览参考 GUID', preview.guid) + field('GUID 计算依据', basis(preview.guidBasis)) +
        field('预览 machine-id', preview.machineId) + '</dl>' : '') + '</div></div>';
  }
  function backups() {
    const write = status.capabilities.write;
    let list = '';
    if (listError) list = note('备份列表读取失败：' + listError);
    else if (items) {
      list = items.length ? '<div class="list">' + items.map(item =>
        '<div class="li"><div class="k"><span class="mono">' + escape(item.name) + '</span><small>' +
        escape(new Date(item.createdAt).toLocaleString()) + ' · ' + escape(item.size) + ' B · ' +
        (item.valid ? '有效' : '损坏') + '</small></div>' +
        button('restore', '恢复', write && item.valid, item.name) + '</div>').join('') + '</div>'
        : '<p class="device-caption">暂无备份</p>';
    }
    return '<div class="device-group"><h3>设备文件备份</h3><div class="row">' +
      button('backup', '创建备份', write && status.exists) + '</div>' + list + '</div>';
  }
  function paint() {
    if (!root?.isConnected) return;
    root.innerHTML = '<div class="row">' + button('refresh', '刷新设备信息') +
      (busy ? '<span class="src" role="status"><i class="spin"></i> ' + escape(busy) + '</span>' : '') +
      '</div>' + note(message) + note(actionError) + note(readError) +
      (status ? deviceInfo() + editor() + backups() +
        '<div class="device-group"><h3>QQ 重启</h3><p class="device-caption">保存、删除或恢复只更改磁盘文件。需要重新加载时，请单独重启 QQ。</p>' +
        button('restart', '重启 QQ', status.capabilities.restart && !restartPending) + '</div>' : '');
  }

  async function readDevice() {
    try {
      status = normalizeStatus(await api('GET', base));
      readError = '';
      if (restartPending) {
        restartPending = false;
        message = '重启请求已接受。已重新读取设备文件，磁盘 MAC：' + (status.mac ?? '—') +
          '。控制台未提供 bridge 实例标识，无法确认实例已更换。';
      }
    } catch (err) {
      status = preview = items = null;
      listError = '';
      readError = '设备状态读取失败：' + describeError(err);
      return;
    }
    try {
      const result = await api('GET', base + '/backups');
      items = Array.isArray(result?.items) ? result.items : [];
      listError = '';
    } catch (err) {
      items = null;
      listError = describeError(err);
    }
  }

  function scheduleReadback() {
    clearTimeout(timer);
    if (restartPending && root.isConnected && checks < 6) {
      timer = setTimeout(() => {
        if (!root.isConnected) return;
        checks++;
        run('refresh');
      }, 5000);
    }
  }

  async function run(action, name) {
    if (busy) return;
    const mac = draft ?? status?.mac ?? '';
    const prompt = {
      delete: '删除磁盘上的 machine-info？现有文件会先备份。',
      restore: '使用备份 ' + name + ' 恢复磁盘上的设备标识？',
      restart: '重启 QQ 进程？当前连接会暂时中断。'
    }[action];
    if (prompt && !window.confirm(prompt)) return;
    busy = {refresh:'读取中', preview:'预览中', random:'生成中', save:'保存中',
      delete:'删除中', backup:'备份中', restore:'恢复中', restart:'提交重启请求中'}[action];
    if (action !== 'refresh') message = actionError = '';
    paint();
    try {
      if (action === 'refresh') {
        await readDevice();
      } else if (action === 'preview' || action === 'random') {
        preview = null;
        preview = await api('POST', base + '/' + action, action === 'random' ? {} : { mac });
        draft = preview.mac;
      } else if (action === 'restart') {
        const result = await api('POST', base + '/restart', {});
        if (result.accepted !== true) throw new Error('后端未确认接受重启请求');
        restartPending = true;
        checks = 0;
        status = preview = items = null;
        message = '重启请求已接受，等待读回设备状态。也可手动刷新。';
      } else {
        let result;
        if (action === 'save') {
          result = await api('PUT', base + '/mac', { mac });
          message = result.changed ? 'MAC 已保存。' : '磁盘 MAC 相同，无需更改。';
        } else if (action === 'delete') {
          result = await api('DELETE', base + '/mac');
          message = result.removed ? '设备文件已删除。' : '设备文件已不存在。';
        } else if (action === 'restore') {
          result = await api('POST', base + '/restore', { name });
          if (!result.restored) throw new Error('后端未确认恢复成功');
          message = '已从 ' + name + ' 恢复。';
        } else if (action === 'backup') {
          result = await api('POST', base + '/backups', {});
          message = '已创建备份：' + result.name;
        } else return;
        if (action !== 'backup') {
          draft = preview = null;
          if (result.backup) message += ' 原文件备份：' + result.backup + '。';
          if (result.restartRequired) message += ' 需单独重启 QQ。';
        }
        await readDevice();
      }
    } catch (err) {
      actionError = '操作失败：' + describeError(err);
      if (!err.unauthorized && !['refresh', 'preview', 'random'].includes(action)) await readDevice();
    } finally {
      busy = '';
      paint();
      scheduleReadback();
    }
  }

  return {
    mount(element) {
      root = element;
      root.onclick = event => {
        const btn = event.target.closest('button[data-device]');
        if (btn && !btn.disabled) run(btn.dataset.device, btn.dataset.name);
      };
      root.oninput = event => {
        if (!event.target.matches('[data-device-mac]')) return;
        draft = event.target.value;
        preview = null;
        root.querySelector('[data-device-preview]').replaceChildren();
      };
      paint();
      run('refresh');
    }
  };
}
