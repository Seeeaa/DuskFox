'use strict';
/** Explicit domain instance. Shared data lives in ctx.state; cross-domain calls use ctx.kernel. */

function logoutMarkerPath() {
  const os = require('node:os');
  const path = require('node:path');
  return path.join(os.homedir(), '.duskfox-logged-out');
}

/** 清掉“已登出”标记：任意一次成功登录（扫码或快速）都意味着标记作废。 */
function clearLogoutMarker() {
  try { require('node:fs').rmSync(logoutMarkerPath(), { force: true }); } catch (error) { /* 忽略 */ }
}

function loginAtPath() {
  const os = require('node:os');
  const path = require('node:path');
  return path.join(os.homedir(), '.duskfox-login-at.json');
}

function readLoginAt() {
  try {
    const data = JSON.parse(require('node:fs').readFileSync(loginAtPath(), 'utf8'));
    const at = Number(data && data.at);
    return { at: Number.isFinite(at) && at > 0 ? at : 0, uin: String((data && data.uin) || '') };
  } catch (error) {
    return null;
  }
}

function writeLoginAt(at, uin) {
  try {
    require('node:fs').writeFileSync(loginAtPath(), JSON.stringify({ at, uin }));
  } catch (error) { /* 忽略 */ }
}

function clearLoginAt() {
  try { require('node:fs').rmSync(loginAtPath(), { force: true }); } catch (error) { /* 忽略 */ }
}

/** 元数据按账号分文件；旧的固定文件不猜归属，原样保留供迁移。 */
function metaPathFor(uin) {
  const os = require('node:os');
  const path = require('node:path');
  return path.join(os.homedir(), '.duskfox-msg-meta-' + String(uin || '') + '.json');
}

function legacyMetaPath() {
  const os = require('node:os');
  const path = require('node:path');
  return path.join(os.homedir(), '.duskfox-msg-meta.json');
}

function accountPath() {
  const os = require('node:os');
  const path = require('node:path');
  return path.join(os.homedir(), '.duskfox-account.json');
}

/** 记住“这台机器上次登录的机器人账号”，避免重启后静默登录成另一个号。 */
function rememberAccount(uin) {
  try {
    if (!/^\d{5,12}$/.test(String(uin || ''))) return;
    require('node:fs').writeFileSync(accountPath(), JSON.stringify({ uin: String(uin), at: Date.now() }));
  } catch (error) { /* 忽略 */ }
}

function rememberedAccount() {
  try {
    const data = JSON.parse(require('node:fs').readFileSync(accountPath(), 'utf8'));
    const uin = String((data && data.uin) || '');
    return /^\d{5,12}$/.test(uin) ? uin : '';
  } catch (error) {
    return '';
  }
}

class MetaDomain {
  constructor(ctx) {
    this.ctx = ctx;
  }

  clearMetaCache() {
    if (this.ctx.state.metaTimer) clearTimeout(this.ctx.state.metaTimer);
    this.ctx.state.metaTimer = null;
    this.ctx.state.metaByMsgId.clear();
    this.ctx.state.peerByMsgId.clear();
  }

  /**
   * 重启后恢复最近消息的 msgId -> 元数据，引用/撤回旧消息才不会丢。
   * 只在账号身份确定后调用：文件名与内容都绑定账号，换号不会读到别人的数据。
   */
  loadMetaCache(uin) {
    const fs = require('node:fs');
    const account = String(uin || '');
    if (!account) return;
    if (this.ctx.state.metaAccount && this.ctx.state.metaAccount !== account) this.clearMetaCache();
    this.ctx.state.metaAccount = account;
    this.ctx.state.metaPath = metaPathFor(account);
    try {
      if (fs.existsSync(legacyMetaPath())) this.ctx.state.probe.metaLegacyPreserved = legacyMetaPath();
    } catch (error) { /* 只做提示，不影响加载 */ }
    if (!fs.existsSync(this.ctx.state.metaPath)) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.ctx.state.metaPath, 'utf8'));
    } catch (error) {
      this.ctx.state.probe.metaLoadError = String(error?.message || error);
      return;
    }
    if (data?.version !== 2 || data.account !== account) {
      this.ctx.state.probe.metaLoadError = '元数据格式或账号归属无效，原件保留：' + this.ctx.state.metaPath;
      this.ctx.state.metaPath = null;
      return;
    }
    const messages = Array.isArray(data && data.messages) ? data.messages : [];
    for (const item of messages) {
      if (!item || !item.msgId) continue;
      const meta = {
        msgId: String(item.msgId),
        msgSeq: String(item.msgSeq ?? ''),
        msgTime: String(item.msgTime ?? ''),
        senderUid: String(item.senderUid ?? ''),
        senderUidStr: String(item.senderUidStr ?? ''),
        senderUin: String(item.senderUin ?? ''),
        peerUid: String(item.peerUid ?? ''),
        chatType: item.chatType,
        account,
      };
      this.ctx.state.metaByMsgId.set(meta.msgId, meta);
      if (meta.peerUid) {
        this.ctx.state.peerByMsgId.set(meta.msgId, { chatType: meta.chatType, peerUid: meta.peerUid, guildId: '' });
      }
    }
    this.ctx.kernel.trimMetaMessages();
    this.ctx.state.probe.metaRestored = this.ctx.state.metaByMsgId.size;
  }

  /** 合并写盘，窗口与内存元数据的保留规则一致。 */
  scheduleMetaFlush() {
    this.ctx.kernel.trimMetaMessages();
    if (this.ctx.state.metaTimer) return;
    this.ctx.state.metaTimer = setTimeout(() => {
      this.ctx.state.metaTimer = null;
      try {
        const fs = require('node:fs');
        if (!this.ctx.state.metaPath) return;
        const messages = [];
        for (const [, meta] of this.ctx.state.metaByMsgId) messages.push(meta);
        // 保留更多消息元数据：Fox 重启后 get_msg/引用要在更长窗口内仍能反查。
        const recent = messages.slice(-this.ctx.state.retention.meta);
        fs.writeFileSync(this.ctx.state.metaPath, JSON.stringify({
          version: 2, account: this.ctx.state.metaAccount || this.ctx.state.uin || '', at: Date.now(), messages: recent,
        }));
        this.ctx.state.probe.metaSaved = recent.length;
      } catch (error) {
        this.ctx.state.probe.metaSaveError = String(error?.message || error);
      }
    }, 2000);
    if (typeof this.ctx.state.metaTimer.unref === 'function') this.ctx.state.metaTimer.unref();
  }
}

module.exports = { MetaDomain, metaPathFor, legacyMetaPath, logoutMarkerPath, clearLogoutMarker, loginAtPath, readLoginAt, writeLoginAt, clearLoginAt, accountPath, rememberAccount, rememberedAccount };
