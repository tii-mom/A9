// A reader belongs to one reviewed module URL, never to a wallet or order.
// Coalesce pending imports. Only a failed import may change the fragment
// on the next explicit load. The content fingerprint stays in the query.
export function accountReader(path, initial) {
  let pending, attempt=0;
  return () => pending ??= (attempt ? import(path+'#'+attempt) : initial()).catch(error=>{
    pending=undefined;
    attempt++;
    throw error;
  });
}
