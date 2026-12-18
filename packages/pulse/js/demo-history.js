// 历史战报样本仅供 Pulse 演示包使用。
export function demoRoundReport(roundId, demoFixture) {
  const id = Number(roundId);
  if (!Number.isInteger(id) || id < 1) return null;
  function report(targetPriceUsdE8, rows) {
    return {
      roundId: id,
      targetPriceUsdE8,
      qualifiedCandles: rows.filter(([,qualified])=>qualified).length,
      candles: rows.map(([twapPriceUsdE8,qualified],candleIndex)=>({twapPriceUsdE8,qualified,candleIndex}))
    };
  }
  if (id===2) {
    const rows = [
      ['241200', true], ['246800', true], ['239500', true], ['224100', false],
      ['248900', true], ['252400', true], ['227800', false], ['254100', true],
      ['259300', true], ['244600', true], ['229400', false], ['256200', true],
    ];
    return report('232000',rows);
  }
  if (id===1) {
    const rows = [
      ['182100', true], ['185400', true], ['171200', false], ['188300', true],
      ['190500', true], ['172900', false], ['184200', true], ['173800', false],
      ['186900', true], ['191200', true], ['174100', false], ['189700', true],
    ];
    return report('180000',rows);
  }
  if (id === 3) {
    return demoFixture('early').detail;
  }

  return null;
}
