// Strings that devices sign. Must stay identical to RemoteConnect.swift and
// RemoteSignalingClient.swift on the Mac and signaling/core.mjs.
export const msg = {
  phoneAuth: (nonce, macId) => `tr-sig-v1|phone-auth|${nonce}|${macId}`,
  pair: (macId, phonePub, nonce, ts) => `tr-pair-v1|${macId}|${phonePub}|${nonce}|${ts}`,
  pairOk: (macId, phoneId, nonce) => `tr-pair-ok-v1|${macId}|${phoneId}|${nonce}`,
  offer: (macId, phoneId, nonce, ts, sdpHash) => `tr-offer-v1|${macId}|${phoneId}|${nonce}|${ts}|${sdpHash}`,
  relay: (macId, phoneId, nonce, ts) => `tr-relay-v1|${macId}|${phoneId}|${nonce}|${ts}`,
  answer: (macId, phoneId, nonce, sdpHash) => `tr-answer-v1|${macId}|${phoneId}|${nonce}|${sdpHash}`,
};
