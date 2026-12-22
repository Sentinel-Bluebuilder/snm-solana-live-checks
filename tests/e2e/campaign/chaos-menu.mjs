// Which chaos round runs next. cancelDeploy and cutDeploy start a real deploy and stop it before payment, so the app's
// funds gate must pass first; once the lane's money sits in bonds (not waited for), they would only be refused for money
// (rc3 run 50863618426: 48 VOID rounds, 8 lanes over 5 % void, 0 FAIL). Such a round is swapped for a free one.
// killFund and killOpen (phase 4b-A) pay a full deploy before the kill; engineDeploy (A11) pays one too.
export const PAID_KINDS = new Set(['cancelDeploy', 'cutDeploy', 'killFund', 'killOpen', 'killOpened', 'killEarly', 'sixProtocols', 'twinDeploy', 'crashDump', 'engineDeploy', 'switchDuringDeploy']);
// Rounds that open a test session (0.2 tDVPN escrow): after the deploys the lane's tDVPN is in bonds, and the app now
// refuses the test plainly (rc8 run 50947100372: 21 such rounds failed on money the campaign locked itself).
export const SESSION_KINDS = new Set(['session', 'receipts', 'killWithdraw', 'twinWithdraw', 'withdrawPartial', 'claimAll']);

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

// Runs inside the app window (page.js(`(${closeCovers})(document)`)): closes one thing covering the window, as a person
// would. The node's recovery phrase sheet (one per CLI deploy, div.fixed.inset-0.z-50) sits on top: tick "I saved",
// Continue. Under it a new profile shows the first-run welcome ([data-onboarding]) until Skip (lanes 50955600810).
// Returns 'none' when nothing covers the window, 'closed' after one close, else what could not be pressed.
// Self-contained: no outside names, it is sent to the window as text.
// Button text carries its icon's ligature name first (MIcon: "arrow_forwardContinue", run 50961775762).
export function closeCovers(doc) {
  const sheet = doc.querySelector('div.fixed.inset-0.z-50');
  if (sheet) {
    const box = sheet.querySelector('input[type=checkbox]');
    if (box && !box.checked) box.click();
    const go = [...sheet.querySelectorAll('button')].find((b) => b.textContent.trim().endsWith('Continue'));
    if (!go) return 'no Continue on the phrase sheet';
    go.click();
    return 'closed';
  }
  const welcome = doc.querySelector('[data-onboarding]');
  if (welcome) {
    const skip = [...welcome.querySelectorAll('button')].find((b) => b.textContent.trim().endsWith('Skip'));
    if (!skip) return 'no Skip on the welcome';
    skip.click();
    return 'closed';
  }
  return 'none';
}

// deploy.status reads in a round that blocks the driver (A11 engineDeploy: a colima restart takes minutes, run 50977479856).
// The app drops a finished job's last frame 60 s after it ends (deploy.ts push), so a null answer after frames were seen
// means the job ended while the driver was blocked: the round goes on to judge the record, the chain and the money.
// A failed read (undefined) keeps the last frame.
export const DEPLOY_ENDED = ['done', 'error', 'cancelled', 'ended'];
export function nextDeployFrame(prev, answer) {
  if (answer === undefined) return prev;
  if (answer === null) return prev ? { phase: 'ended', message: '', expired: true } : undefined;
  return answer;
}
