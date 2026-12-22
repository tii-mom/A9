import { formatServiceProtocolVersion } from './v15-indexer.mjs';

// These fields alone are shared with anonymous clients. Internal alert state stays private.
export function healthSummary(env, checks, alertState = checks?.alerts?.state) {
  const protocolVersion = checks?.protocolVersion || env.A9_PROTOCOL_VERSION || 'v17';
  const serviceVersion = checks?.serviceVersion || formatServiceProtocolVersion(protocolVersion);
  const alertDeliveryDegraded = checks?.alertDeliveryDegraded === true || alertState?.unavailable === true || alertState?.stuckClaims > 0;
  const operationalDegraded = alertDeliveryDegraded || checks?.payouts?.degraded === true;
  const publicReady = checks?.publicReady === true && !operationalDegraded && checks.ready === true;
  return { protocolVersion, serviceVersion, alertDeliveryDegraded, operationalDegraded, publicReady };
}
