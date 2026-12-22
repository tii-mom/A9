// Internal simulation only. No wallet, transfer, oracle or A9 pool input.
const TARGETS = [1160, 5000, 10000];
const NANO = 1_000_000_000n;

function amount(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,35})$/.test(value)) throw new TypeError('INVALID_OPS_AMOUNT');
  return BigInt(value);
}

export function parseOpsAssumptions({ poolBps = '7000', gramUsd } = {}) {
  if (typeof poolBps !== 'string' || !/^(0|[1-9]\d{0,4})$/.test(poolBps) || Number(poolBps) > 10000) {
    throw new TypeError('INVALID_OPS_RATIO');
  }
  if (gramUsd == null) return { poolBps: Number(poolBps), usdMicrosPerGram: null };
  if (typeof gramUsd !== 'string' || !/^(0|[1-9]\d{0,8})(\.\d{1,6})?$/.test(gramUsd)) {
    throw new TypeError('INVALID_OPS_RATE');
  }
  const [units, fraction = ''] = gramUsd.split('.');
  const micros = BigInt(units + fraction.padEnd(6, '0'));
  if (!micros) throw new TypeError('INVALID_OPS_RATE');
  return { poolBps: Number(poolBps), usdMicrosPerGram: String(micros) };
}

// Non-sale refunds return excluded receipts. Only a refund against a counted
// sale reduces its principal, exactly once across pending -> confirmed.
// The operating earmark excludes refund principal and includes the gas floor.
export function simulateOpsFunds(ledger, options) {
  const { poolBps, usdMicrosPerGram } = parseOpsAssumptions(options);
  const out = {};
  for (const field of ['completedGrossNano', 'deliveryFeesNano', 'lockedNano', 'unpaidQuoteNano',
    'unmatchedNano', 'internalTopupNano', 'pendingRefundNano', 'paidRefundNano', 'saleRefundNano']) {
    out[field] = String(amount(ledger[field]));
  }
  const gross = amount(out.completedGrossNano);
  const fees = amount(out.deliveryFeesNano);
  const returns = amount(out.saleRefundNano);
  if (fees + returns > gross || returns > amount(out.pendingRefundNano) + amount(out.paidRefundNano)) {
    throw new Error('OPS_LEDGER_MISMATCH');
  }
  const net = gross - fees - returns;
  const reserve = ledger.operatingReserveNano === null ? null : amount(ledger.operatingReserveNano);
  const distributable = ledger.reconciled === true && reserve !== null ? (net > reserve ? net - reserve : 0n) : null;
  const pool = distributable === null ? null : distributable * BigInt(poolBps) / 10000n;
  const estimate = pool === null || usdMicrosPerGram === null ? null : pool * BigInt(usdMicrosPerGram) / NANO;
  return {
    ...out, simulationOnly: true, poolBps, operatingBps: 10000 - poolBps, netSalesNano: String(net),
    operatingReserveNano: reserve?.toString() ?? null, distributableNano: distributable?.toString() ?? null,
    poolNano: pool?.toString() ?? null, operationsNano: pool === null ? null : String(distributable - pool),
    usdMicrosPerGram, estimatedUsdMicros: estimate?.toString() ?? null, exchangedUsdt: null,
    targets: TARGETS.map(usdt => {
      const goal = BigInt(usdt) * 1_000_000n;
      return { usdt, progressBps: estimate === null ? null : String(estimate * 10000n / goal),
        gapUsdMicros: estimate === null ? null : String(estimate < goal ? goal - estimate : 0n) };
    }),
  };
}
