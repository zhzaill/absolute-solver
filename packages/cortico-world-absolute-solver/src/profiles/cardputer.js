/** Legacy Cardputer firmware dialect; no listener, hub or robot safety layer. */
export const CARDPUTER_PROFILE = Object.freeze({
  id: 'cardputer',
  label: 'Cardputer',
  serverName: 'cortico-world-cardputer',
  helloDefaults: Object.freeze({
    deviceKind: 'cardputer',
    caps: Object.freeze(['text', 'confirm', 'display']),
  }),
  senderKeyFor(deviceKind) {
    const kind = String(deviceKind || 'cardputer');
    return kind.startsWith('cardputer') ? 'cardputer' : kind;
  },
});

export default CARDPUTER_PROFILE;
