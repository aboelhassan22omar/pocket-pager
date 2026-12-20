// Both wallets behind one face: Apple Wallet (iPhone) and Google Wallet (Android) carry the
// same loyalty card (one serial per branch and device). Either may be off (not configured).

export function createWallets({ apple, google, control }) {
  if (!apple && !google) return null;
  return {
    apple,
    google,
    /** A device's points changed at a branch: both cards follow. */
    cardChanged(branchId, deviceHash) {
      apple?.cardChanged(branchId, deviceHash);
      if (google) {
        const pass = control.walletPass(branchId, deviceHash);
        if (pass?.google_at) google.updateCard(branchId, pass);
      }
    },
    /** The branch's place, name or words changed: every card of it is redrawn. */
    branchChanged(branchId) {
      const passes = control.touchBranchPasses(branchId);
      if (apple) for (const p of passes) apple.pushSerial(p.serial);
      google?.branchChanged(branchId);
    },
    /** «بقالنا كتير»: the card (already marked nudged) tells its phone. */
    async send(branchId, pass, text) {
      if (apple && control.walletHeld(pass.serial)) await apple.pushSerial(pass.serial);
      if (google && pass.google_at) await google.message(branchId, pass, text);
    },
  };
}
