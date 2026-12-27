"use strict";
const { BridgeError, CODES } = require('./errors.cjs');

// Only the fields used by the native poke command; no packet hooks or login code.
function integer(value) {
  let number = BigInt(value);
  const bytes = [];
  do { let byte = Number(number & 127n); number >>= 7n; if (number) byte |= 128; bytes.push(byte); } while (number);
  return Buffer.from(bytes);
}
function scalar(field, value) { return Buffer.concat([integer(field * 8), integer(value)]); }
function block(field, value) { return Buffer.concat([integer(field * 8 + 2), integer(value.length), value]); }
function pokeRequest(scene, peerId, targetId) {
  const peer = BigInt(peerId), target = BigInt(targetId);
  if (peer < 1n || peer > 0xffffffffn || target < 1n || target > 0xffffffffn)
    throw new BridgeError(CODES.BAD_REQUEST, '戳一戳账号和群号必须为有效 uint32');
  const body = Buffer.concat([scalar(1, target), scalar(scene === 'group' ? 2 : 5, peer), scalar(6, 0)]);
  return Buffer.concat([scalar(1, 0xed3), scalar(2, 1), block(4, body), scalar(12, 1)]);
}
function pokeResponse(value) {
  const bytes = value?.rspbuffer;
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳未取得原生回执');
  const buffer = Buffer.from(bytes);
  let offset = 0, code = 0n, message = '', known = false;
  const read = () => {
    let result = 0n, shift = 0n;
    while (offset < buffer.length && shift < 70n) {
      const byte = buffer[offset++]; result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
      shift += 7n;
    }
    throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳回执 varint 无效');
  };
  while (offset < buffer.length) {
    const tag = read(), field = Number(tag >> 3n), wire = Number(tag & 7n);
    if (wire === 0) { const item = read(); if ([1, 2, 3].includes(field)) known = true; if (field === 3) code = item; }
    else if (wire === 2) {
      const length = Number(read());
      if (!Number.isSafeInteger(length) || offset + length > buffer.length) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳回执长度无效');
      if (field === 4 || field === 5) known = true;
      if (field === 5) message = buffer.toString('utf8', offset, offset + length);
      offset += length;
    } else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳回执 wire 无效');
    if (offset > buffer.length) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳回执截断');
  }
  if (!known) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '戳一戳回执缺少有效字段');
  if (code !== 0n) throw new BridgeError(CODES.SEND_FAILED, '戳一戳失败: ' + code + ' ' + message);
  return { ok: true, submission: 'confirmed' };
}
module.exports = { pokeRequest, pokeResponse };
