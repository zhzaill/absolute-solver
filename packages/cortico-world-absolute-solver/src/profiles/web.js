/** Neutral wire-v1 profile. Peers must explicitly declare deviceKind. */
export const WEB_PROFILE = Object.freeze({
  id: 'web',
  label: 'Web / wire v1',
  serverName: 'cortico-world-absolute-solver',
  // A missing kind fails validation; undeclared capabilities grant only plain text.
  helloDefaults: Object.freeze({ deviceKind: null, caps: Object.freeze(['text']) }),
  senderKeyFor(deviceKind) {
    return String(deviceKind || 'generic');
  },
});

export default WEB_PROFILE;
