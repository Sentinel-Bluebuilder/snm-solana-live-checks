// Which chaos round runs next. cancelDeploy and cutDeploy start a real deploy and stop it before payment, so the app's
// funds gate must pass first; once the lane's money sits in bonds (not waited for), they would only be refused for money
// (rc3 run 50863618426: 48 VOID rounds, 8 lanes over 5 % void, 0 FAIL). Such a round is swapped for a free one.
export const PAID_KINDS = new Set(['cancelDeploy', 'cutDeploy']);

export async function pickRound(menu, pick, canPay) {
  const kind = pick(menu);
  if (!PAID_KINDS.has(kind)) return kind;
  let ok = false;
  try {
    ok = await canPay();
  } catch (err) {
    console.log(`money check before ${kind} failed (${String(err?.message ?? err).slice(0, 120)}): a free round runs`);
  }
  return ok ? kind : pick(menu.filter((k) => !PAID_KINDS.has(k)));
}
