// Which chaos round runs next. cancelDeploy and cutDeploy start a real deploy and stop it before payment, so the app's
// funds gate must pass first; once the lane's money sits in bonds (not waited for), they would only be refused for money
// (rc3 run 50863618426: 48 VOID rounds, 8 lanes over 5 % void, 0 FAIL). Such a round is swapped for a free one.
// killFund and killOpen (phase 4b-A) pay a full deploy before the kill; engineDeploy (A11) pays one too.
export const PAID_KINDS = new Set(['cancelDeploy', 'cutDeploy', 'killFund', 'killOpen', 'killOpened', 'killEarly', 'sixProtocols', 'twinDeploy', 'crashDump', 'engineDeploy', 'switchDuringDeploy']);
// Rounds that open a test session (0.2 tDVPN escrow): after the deploys the lane's tDVPN is in bonds, and the app now
// refuses the test plainly (rc8 run 50947100372: 21 such rounds failed on money the campaign locked itself).
export const SESSION_KINDS = new Set(['session', 'receipts', 'killWithdraw', 'twinWithdraw', 'withdrawPartial']);

async function affordable(kind, check) {
  try {
    return await check();
  } catch (err) {
    console.log(`money check before ${kind} failed (${String(err?.message ?? err).slice(0, 120)}): a free round runs`);
    return false;
  }
}

export async function pickRound(menu, pick, canPay, canTest) {
  const kind = pick(menu);
  const paid = PAID_KINDS.has(kind);
  const session = !!canTest && SESSION_KINDS.has(kind);
  if (!paid && !session) return kind;
  if (paid && (await affordable(kind, canPay))) return kind;
  if (!paid && (await affordable(kind, canTest))) return kind;
  // A menu of paid rounds only (--menu killFund,killOpen) has nothing free to swap in: null ends the lane's rounds.
  const free = menu.filter((k) => !PAID_KINDS.has(k) && !(canTest && SESSION_KINDS.has(k)));
  return free.length ? pick(free) : null;
}
