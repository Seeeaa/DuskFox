"use strict";

/** Read the actual image header; a filename is not a media type. */
function imageInfo(bytes) {
  let format = '', width = 0, height = 0;
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    format = 'png'; width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20);
  } else if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) {
    format = 'gif'; width = bytes.readUInt16LE(6); height = bytes.readUInt16LE(8);
  } else if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    format = 'jpeg';
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset++] !== 255) continue;
      while (offset < bytes.length && bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 217 || marker === 218) break;
      if (marker === 0 || marker === 1 || marker >= 208 && marker <= 215) continue;
      if (offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
        if (length < 8) break;
        height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5); break;
      }
      offset += length;
    }
  } else if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp';
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const kind = bytes.toString('ascii', offset, offset + 4);
      const length = bytes.readUInt32LE(offset + 4), data = offset + 8;
      if (data + length > bytes.length) break;
      if (kind === 'VP8X' && length >= 10) {
        width = bytes.readUIntLE(data + 4, 3) + 1; height = bytes.readUIntLE(data + 7, 3) + 1; break;
      }
      if (kind === 'VP8 ' && length >= 10 && bytes[data + 3] === 157 && bytes[data + 4] === 1 && bytes[data + 5] === 42) {
        width = bytes.readUInt16LE(data + 6) & 16383; height = bytes.readUInt16LE(data + 8) & 16383; break;
      }
      if (kind === 'VP8L' && length >= 5 && bytes[data] === 47) {
        width = 1 + (bytes[data + 1] | (bytes[data + 2] & 63) << 8);
        height = 1 + ((bytes[data + 2] >> 6) | bytes[data + 3] << 2 | (bytes[data + 4] & 15) << 10); break;
      }
      offset = data + length + (length & 1);
    }
  } else if (bytes.length >= 26 && bytes.toString('ascii', 0, 2) === 'BM') {
    format = 'bmp';
    const header = bytes.readUInt32LE(14);
    if (header === 12) { width = bytes.readUInt16LE(18); height = bytes.readUInt16LE(20); }
    else if (header >= 40 && bytes.length >= 30) { width = bytes.readInt32LE(18); height = Math.abs(bytes.readInt32LE(22)); }
  }
  if (!format || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    throw new Error('IMAGE_METADATA_INVALID: format=' + (format || 'unknown') + ' width=' + width + ' height=' + height + ' size=' + bytes.length);
  return { format, width, height, picType: format === 'gif' ? 2000 : 1000 };
}
module.exports = { imageInfo };
