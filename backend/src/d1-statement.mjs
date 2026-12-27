// Bind values only. The caller chooses first/all/run or an atomic batch.
// Each statement belongs to the supplied D1 binding and is never cached.
export function bindSql(db, sql, ...params) {
  return db.prepare(sql).bind(...params);
}
