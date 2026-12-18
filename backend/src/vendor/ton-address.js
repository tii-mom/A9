export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function base64UrlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function crc16Ccitt(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** Parse friendly or raw TON addresses, validating their checksum and workchain. */
export function parseTonAddress(addr) {
  const s = String(addr || '').trim();
  if (s.includes(':')) {
    const parts = s.split(':');
    if (parts.length !== 2) throw new Error(`invalid raw TON address: ${s}`);
    const [wcStr, hex] = parts;
    if (!/^-?\d+$/.test(wcStr) || !/^[0-9a-fA-F]{64}$/.test(hex || '')) throw new Error(`invalid raw TON address: ${s}`);
    const wc = Number(wcStr);
    if (wc !== 0 && wc !== -1) throw new Error(`invalid TON workchain: ${wcStr}`);
    const hash = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) hash[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return { workchain: wc, hash, bounceable: null, testOnly: null };
  }
  const bytes = base64UrlToBytes(s);
  if (bytes.length !== 36) throw new Error(`invalid friendly TON address length: ${bytes.length}`);
  const expectedCrc = (bytes[34] << 8) | bytes[35];
  if (crc16Ccitt(bytes.subarray(0, 34)) !== expectedCrc) throw new Error('invalid friendly TON address CRC16 checksum');
  const tag = bytes[0];
  const testOnly = (tag & 0x80) !== 0;
  const baseTag = tag & 0x7f;
  if (baseTag !== 0x11 && baseTag !== 0x51) throw new Error(`invalid friendly TON address tag: 0x${tag.toString(16)}`);
  const workchain = bytes[1] === 0xff ? -1 : bytes[1];
  if (workchain !== 0 && workchain !== -1) throw new Error(`invalid TON workchain: ${workchain}`);
  return { workchain, hash: bytes.subarray(2, 34), bounceable: baseTag === 0x11, testOnly };
}

/** Display/copy format only; never changes the wallet identity or transaction source. */
export function formatTonAddress(addr, { testnet = false, bounceable = false } = {}) {
  const { workchain, hash } = parseTonAddress(addr);
  const bytes = new Uint8Array(36);
  bytes[0] = (bounceable ? 0x11 : 0x51) | (testnet ? 0x80 : 0);
  bytes[1] = workchain & 0xff;
  bytes.set(hash, 2);
  const checksum = crc16Ccitt(bytes.subarray(0, 34));
  bytes[34] = checksum >> 8;
  bytes[35] = checksum & 0xff;
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_');
}

export function canonicalWalletKey(addr) {
  const s = String(addr || '').trim();
  if (!s) return '';
  try {
    const p = parseTonAddress(s);
    const hex = Array.from(p.hash, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${p.workchain}:${hex}`;
  } catch (_) {
    return s;
  }
}
