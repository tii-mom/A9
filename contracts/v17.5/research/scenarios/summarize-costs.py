"""Read Acton console output from stdin. Outputs a CSV in nanoGRAM integer units."""
import csv, sys
rows = {}
for line in sys.stdin:
    if 'ROW ' not in line:
        continue
    name, *terms = line.split('ROW ', 1)[1].split()
    row = rows.setdefault(name, {})
    for term in terms:
        k,v = term.split('=')
        assert k not in row
        row[k]=int(v)
cases = {
    'pass-split': ['stake_split','pass_0','pass_7','pass_14'],
    'pass-once': ['stake_once','once_14'],
    'miss': ['stake_miss','miss_0'],
    'early-exit': ['stake_exit','exit_1h'],
}
columns = 'txs attach returns receiveFee credit spend ticketDelta rcDelta rcJWDelta ownerJWDelta masterDelta feeSum fwdSum network diff'.split()
writer = csv.DictWriter(sys.stdout,fieldnames=['sample']+columns)
writer.writeheader()
for label, keys in cases.items():
    total = {k:sum(rows[key][k] for key in keys) for k in columns}
    assert total['returns'] - total['receiveFee'] == total['credit']
    assert total['attach'] - total['credit'] == total['spend']
    assert total['spend'] - sum(v for k,v in total.items() if k.endswith('Delta')) == total['network']
    assert total['feeSum'] + total['fwdSum'] == total['network']
    # v17.5: TICKET_MIN_BALANCE = 0.1 GRAM (was 0.02 GRAM in v17.4).
    assert total['ticketDelta'] == 100000000 and total['diff'] == 0
    writer.writerow(dict(sample=label, **total))
