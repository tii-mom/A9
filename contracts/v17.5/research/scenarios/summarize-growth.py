"""Summarise Acton's ordinary 36-hour rounds. Storage fees in 10^-9 GRAM. Gas in VM units."""
from pathlib import Path
import statistics, sys, csv
raw = Path(sys.argv[1]).read_text()
if "1 passed in 1 file" not in raw:
    raise SystemExit("Expected a completed Acton growth test")
out = csv.writer(sys.stdout, lineterminator='\n')
samples, account, data = {}, {}, {}
for line in raw.splitlines():
    line=line.strip()
    if not line.startswith(("DATA,","ROUND,","ACCOUNT,")):
        continue
    kind,index,*vals=line.split(',')
    target={'DATA':data,'ACCOUNT':account,'ROUND':samples}[kind]
    assert int(index) not in target
    target[int(index)] = list(map(int,vals))
assert list(samples)==list(range(1,max(samples)+1)) and list(data)==list(account)
assert max(data)==max(samples)
out.writerow(['round','days','data_cells','data_bits','account_cells','account_bits','open_gas','settle_gas','open_gas_median_last_100','settle_gas_median_last_100','settle_storage_fee_nanoGRAM','cumulative_settle_storage_fee_nanoGRAM'])
for n,(cells,bits,_) in data.items():
    row=[n,n*1.5,cells,bits,*account[n]]
    if n:
        ogas,sgas,fee = samples[n]
        medians=[statistics.median(samples[k][i] for k in range(max(1,n-99),n+1)) for i in range(2)]
        row.extend([ogas,sgas,*medians,fee,sum(samples[k][2] for k in range(1,n+1))])
    else:
        row.extend(['','','','','',0])
    out.writerow(row)
