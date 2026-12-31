// Reuse the same render helpers in the host and the on-demand views.
// Export only presentation helpers and the numeric scale. No user state.
export { a9Line, raw, scale } from '../js/money.js';
export {workbench,element,billRow,note,transactionList} from './workbench.js';
export { cardFace, icon } from '../js/primitives.js';
export { reference, foldedReference, bindReferenceIcons } from './verification.js';
export { failureNotice } from './notices.js';
