import type { RemovalStage } from '../../../shared/types';
import { msg, t, type Msg } from '../i18n';

// ─── What a removal is doing, in words ───

const LABEL: Record<RemovalStage, Msg> = {
  redeem: msg('Collecting pending payments'),
  stop: msg('Stopping the node'),
  delist: msg('Delisting'),
  close: msg('Closing the node'),
  unbonding: msg('Bond unlocking'),
  'withdraw-bond': msg('Withdrawing the bond'),
  sweep: msg('Returning funds to your wallet'),
  done: msg('Removed'),
};

export const removalLabel = (stage: RemovalStage): string => t(LABEL[stage]);

const WORKING: readonly RemovalStage[][] = [['redeem'], ['stop'], ['delist', 'close']];

/** "Step 2 of 3" until the node is closed; nothing while the bond waits. */
export function removalStep(stage: RemovalStage): string | undefined {
  const at = WORKING.findIndex((stages) => stages.includes(stage));
  return at < 0 ? undefined : t('Step {step} of {steps}', { step: at + 1, steps: WORKING.length });
}
