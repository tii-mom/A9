// A9 v17.5 — 逐笔入金编号 depositId 纯函数。
// 主控接受入金时分配 depositId = (roundId << 32) | roundSeq（RoundMeta.nextDepositSeq 自增），
// 与用户 queryId 无关；高 32 位为轮次，低 32 位为本轮序号。

const UINT32_MAX = 0xffffffffn;
const UINT64_MAX = 0xffffffffffffffffn;

function asUint32(value, label) {
  if (typeof value === 'bigint' && value >= 0n && value <= UINT32_MAX) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= Number(UINT32_MAX)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]{1,8}|0|[1-9]\d{0,9})$/i.test(value.trim())) {
    const n = BigInt(value.trim());
    if (n <= UINT32_MAX) return n;
  }
  throw new RangeError(`${label} must be uint32`);
}

/** depositId(roundId, seq) = (roundId << 32) | seq。 */
export function depositId(roundId, seq) {
  return (asUint32(roundId, 'roundId') << 32n) | asUint32(seq, 'seq');
}

/** 拆分 depositId 为 { roundId, seq }（均为 number；uint32 范围内安全）。 */
export function splitDepositId(value) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) n = BigInt(value);
  else if (typeof value === 'string' && /^(?:0x[0-9a-f]{1,16}|0|[1-9]\d{0,19})$/i.test(value.trim())) n = BigInt(value.trim());
  else throw new RangeError('depositId must be uint64');
  if (n < 0n || n > UINT64_MAX) throw new RangeError('depositId must be uint64');
  return { roundId: Number(n >> 32n), seq: Number(n & UINT32_MAX) };
}
