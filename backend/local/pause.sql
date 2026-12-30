-- Stop new commitments. Do not drop tables or overwrite any accepted order.
UPDATE p0_season SET accepting=0,rev=rev+1 WHERE id=1;
UPDATE p0_market SET active=0 WHERE id=1;
