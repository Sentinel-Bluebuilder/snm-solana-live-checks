import { useEffect, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { QRCode } from '../components/QRCode';
import { useApp } from '../store/app';
import { DEPLOY_MIN_DVPN, DEPLOY_MIN_SOL } from '../components/DeploymentForm';
import { fmtSpendable, shortAddr } from '../lib/format';
import { pickCheckPositions, wrongPhraseWords } from '../../../shared/phrase-check';
import type { WalletState } from '../../../shared/types';
import { fixed, rich, t } from '../i18n';
import { copySecret } from '../lib/copy-secret';

export function WalletSetup() {
  const { wallet, setWallet, navigate, pushToast, confirm, chainHealth } = useApp();
  const rpcDown = chainHealth.length > 0 && chainHealth.every((h) => !h.reachable);

  // Creating, restoring or importing replaces the wallet secret on disk. Never silently.
  const confirmReplace = async (): Promise<boolean> => {
    if (!wallet?.address) return true;
    const held = wallet.balanceReadAt === undefined ? { balanceDVPN: '—', balanceSOL: '—' } : { balanceDVPN: fmtSpendable(wallet.balanceDVPN), balanceSOL: fmtSpendable(wallet.balanceSOL ?? 0, 9) };
    return confirm({
      title: t('Replace the current wallet?'),
      body: (wallet.secretKind === 'keyfile' ? t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its key file can restore it. Type REPLACE to continue.', { address: wallet.address, ...held }) : t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its recovery phrase can restore it. Type REPLACE to continue.', { address: wallet.address, ...held })),
      tone: 'danger',
      confirmLabel: t('Replace wallet'),
      requireType: 'REPLACE',
    });
  };
  const [mode, setMode] = useState<'choose' | 'restore' | 'keyfile' | 'reveal' | 'funded'>(
    wallet?.address ? 'funded' : 'choose',
  );
  const [mnemonic, setMnemonic] = useState('');
  const [freshMnemonic, setFreshMnemonic] = useState<{ address: string; phrase: string } | null>(null);
  const [confirmedBackup, setConfirmedBackup] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chainError, setChainError] = useState<string | null>(null);

  const address = wallet?.address;
  const lastAddress = useRef(address);
  useEffect(() => {
    if (lastAddress.current === address) return;
    lastAddress.current = address;
    setFreshMnemonic((current) => current?.address === address ? current : null);
    setMnemonic('');
    setConfirmedBackup(false);
    setCopied(false);
    setError(null);
    setChainError(null);
    setMode(address ? 'funded' : 'choose');
  }, [address]);

  function acceptWallet(result: WalletState, requestEpoch: number): boolean {
    const current = useApp.getState();
    if (!result.address) return false;
    if (current.walletEpoch !== requestEpoch) {
      return current.walletEpoch === requestEpoch + 1 && current.wallet?.address === result.address;
    }
    setWallet(result);
    return true;
  }

  const doCreate = async () => {
    const requestEpoch = useApp.getState().walletEpoch;
    setError(null);
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const res = await window.api.wallet.create(address ?? null);
      if (!res.wallet.address || !acceptWallet(res.wallet, requestEpoch)) return;
      setFreshMnemonic({ address: res.wallet.address, phrase: res.mnemonic });
      setMode('reveal');
      pushToast({
        title: t('Wallet created'),
        body: t('Save your recovery phrase first.'),
        tone: 'success',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const mnemonicWordCount = mnemonic.trim().split(/\s+/).filter(Boolean).length;
  const validBip39Lengths = [12, 15, 18, 21, 24];
  const mnemonicLengthOk = validBip39Lengths.includes(mnemonicWordCount);

  const doRestore = async () => {
    const requestEpoch = useApp.getState().walletEpoch;
    setError(null);
    if (!mnemonicLengthOk) {
      setError(
        t('A phrase has 12, 15, 18, 21 or 24 words. You entered {mnemonicWordCount}.', { mnemonicWordCount }),
      );
      return;
    }
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const w = await window.api.wallet.restore(mnemonic.trim(), address ?? null);
      // The phrase has done its work: it must not be on screen again if this form is reopened.
      setMnemonic('');
      if (!acceptWallet(w, requestEpoch)) return;
      setMode('funded');
      pushToast({
        title: t('Wallet restored'),
        body: shortAddr(w.address, 10, 6),
        tone: 'success',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Import a solana-keygen key file (64-byte JSON). The file's text goes to the
  // main process, which encrypts it with the OS keychain before writing anything.
  const doImportKeyFile = async (file: File | undefined) => {
    const requestEpoch = useApp.getState().walletEpoch;
    if (!file) return;
    setError(null);
    if (file.size > 4096) {
      setError(t('That file is too large to be a key file.'));
      return;
    }
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const w = await window.api.wallet.importKey(await file.text(), address ?? null);
      if (!acceptWallet(w, requestEpoch)) return;
      setMode('funded');
      pushToast({ title: t('Wallet imported from key file'), body: shortAddr(w.address, 10, 6), tone: 'success' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The funded view needs a wallet. Logging out while this screen is still mounted (right after
  // Create → Continue) used to leave it on 'funded' with no wallet, which renders nothing.
  useEffect(() => {
    if (mode === 'funded' && !wallet?.address) setMode('choose');
  }, [mode, wallet?.address]);

  const doRefresh = async () => {
    const requestEpoch = useApp.getState().walletEpoch;
    setRefreshing(true);
    setChainError(null);
    try {
      // Asked directly, not through the store: the store keeps the last wallet on a failure, and
      // this screen has to say that the balance was not read.
      const next = await window.api.wallet.refreshBalance();
      if (useApp.getState().walletEpoch === requestEpoch) setWallet(next);
    } catch (e) {
      if (useApp.getState().walletEpoch === requestEpoch) setChainError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  // Probe chain on entry to the funded view so a balance of 0 with a
  // dead RPC surfaces as "chain unreachable" instead of "wallet empty".
  useEffect(() => {
    if (mode !== 'funded' || busy || !wallet?.address || freshMnemonic?.address === wallet.address) return;
    let cancelled = false;
    (async () => {
      try {
        const next = await window.api.wallet.refreshBalance();
        if (!cancelled) {
          setWallet(next);
          setChainError(null);
        }
      } catch (e) {
        if (!cancelled) setChainError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, busy, freshMnemonic, wallet?.address]);

  const copyAddress = async () => {
    if (!wallet?.address) return;
    try {
      await navigator.clipboard.writeText(wallet.address);
    } catch (e) {
      console.warn('[wallet setup] copy failed', e);
      pushToast({ title: t('Could not copy address'), body: t('Select the receiving address to copy it manually.'), tone: 'error' });
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="flex flex-col gap-5 max-w-4xl mx-auto w-full pb-6">
      <PageHeader
        title={t('Wallet setup')}
        subtitle={t('Your recovery phrase or key file is encrypted and stays on this device.')}
      />

      {mode === 'choose' && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <ChoiceCard
            icon="add_circle"
            title={t('Create new wallet')}
            desc={t('Get a new 24-word recovery phrase. It is shown once, so write it down.')}
            cta={busy ? t('Working…') : t('Create wallet')}
            ctaIcon="arrow_forward"
            busy={busy}
            onClick={doCreate}
            tone="accent"
          />
          <ChoiceCard
            icon="restore"
            title={t('Enter a recovery phrase')}
            desc={t('For a wallet you already have. Nodes made from its phrase come back too.')}
            cta={t('Enter phrase')}
            ctaIcon="arrow_forward"
            busy={busy}
            onClick={() => { setError(null); setMode('restore'); }}
            secondary
            tone="muted"
          />
          <ChoiceCard
            icon="upload_file"
            title={t('Use a key file')}
            desc={t('A Solana key file (.json). It has no recovery phrase, so the file is the only way back in.')}
            cta={t('Use key file')}
            ctaIcon="arrow_forward"
            busy={busy}
            onClick={() => { setError(null); setMode('keyfile'); }}
            secondary
            tone="muted"
          />
          {error && <div className="md:col-span-3 callout callout-danger">{t(error)}</div>}
        </div>
      )}

      {mode === 'restore' && (
        <div className="card">
          <div className="card-header">
            <div className="card-title">{t('Enter your recovery phrase')}</div>
          </div>
          <div className="card-body flex flex-col gap-3">
            <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t('Paste your recovery phrase. It is encrypted at once and never saved as plain text.')}
            </p>
            <ul className="text-xs leading-relaxed list-disc ps-5" style={{ color: 'var(--text-muted)' }}>
              <li>{t('Nodes made with “Use my wallet phrase” come back with their keys. You can withdraw from them at once.')}</li>
              <li>{t('Other nodes this wallet paid for are shown view only. Connect their server to manage them.')}</li>
            </ul>
            <textarea
              value={mnemonic}
              onChange={(e) => setMnemonic(e.target.value)}
              rows={4}
              placeholder={t('tribe solution puppy eager nasty lonely …')}
              className="field-input mono-inline text-sm"
              style={{ lineHeight: 1.7 }}
              aria-invalid={mnemonicWordCount > 0 && !mnemonicLengthOk}
            />
            <div
              className="flex items-center justify-between text-[11px]"
              style={{ color: 'var(--text-dim)' }}
            >
              <span>
                {mnemonicWordCount === 0
                  ? t('Awaiting input')
                  : mnemonicLengthOk
                  ? t('{mnemonicWordCount} words, valid length', { mnemonicWordCount })
                  : t('{mnemonicWordCount} words. Needs 12, 15, 18, 21 or 24.', { mnemonicWordCount })}
              </span>
              <span>{t('BIP-39')}</span>
            </div>
            {error && <div className="callout callout-danger text-xs">{t(error)}</div>}
            <div className="flex gap-2 justify-end">
              <button
                className="btn btn-secondary"
                onClick={() => { setError(null); setMode('choose'); }}
                disabled={busy}
              >
                {t('Back')}
              </button>
              <button
                className="btn btn-primary"
                onClick={doRestore}
                disabled={busy || !mnemonicLengthOk}
              >
                {busy ? t('Restoring…') : t('Restore wallet')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {mode === 'keyfile' && (
        <div className="card">
          <div className="card-header">
            <div className="card-title">{t('Use a key file')}</div>
          </div>
          <div className="card-body flex flex-col gap-3">
            <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t('Choose a Solana key file (.json). The app keeps an encrypted copy and does not change your file.')}
            </p>
            <div className="callout callout-warn text-xs">
              {t('Keep your file safe. This wallet has no recovery phrase: without the file it cannot be restored, and it cannot make node keys from a phrase.')}
            </div>
            {error && <div className="callout callout-danger text-xs">{t(error)}</div>}
            <div className="flex gap-2 justify-end">
              <button className="btn btn-secondary" onClick={() => { setError(null); setMode('choose'); }} disabled={busy}>
                {t('Back')}
              </button>
              <label className={`btn btn-primary cursor-pointer${busy ? ' opacity-60' : ''}`}>
                <MIcon name="upload_file" size={14} />
                {busy ? t('Working…') : t('Choose key file')}
                <input
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  disabled={busy}
                  onChange={(e) => {
                    void doImportKeyFile(e.target.files?.[0]);
                    e.target.value = ''; // choosing the same file again must work
                  }}
                />
              </label>
            </div>
          </div>
        </div>
      )}

      {freshMnemonic && freshMnemonic.address === address && (
        <MnemonicReveal
          mnemonic={freshMnemonic.phrase}
          copied={copied}
          onCopy={async () => {
            await copySecret(freshMnemonic.phrase);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }}
          confirmedBackup={confirmedBackup}
          onConfirm={(v) => setConfirmedBackup(v)}
          onContinue={() => {
            setFreshMnemonic(null);
            setMode('funded');
          }}
        />
      )}

      {mode === 'funded' && wallet?.address && freshMnemonic?.address !== address && (
        <>
          <div className="card">
            <div className="card-header">
              <div className="card-title">{t('Funding status')}</div>
              {wallet.balanceReadAt === undefined ? (
                <span className="chip chip-muted">{t('Balance not read yet')}</span>
              ) : wallet.balanceDVPN >= DEPLOY_MIN_DVPN && (wallet.balanceSOL ?? 0) >= DEPLOY_MIN_SOL ? (
                <span className="chip chip-success">
                  <MIcon name="verified" size={12} />
                  {t('Ready')}
                </span>
              ) : (
                <span className="chip chip-warn">{t('Not funded yet')}</span>
              )}
            </div>
            <div className="card-body flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4">
                <QRCode value={wallet.address} size={104} />
                <div className="flex-1 min-w-0 w-full">
                  <div
                    className="text-[11px] uppercase tracking-wider mb-1"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Wallet address')}
                  </div>
                  <div
                    className="mono-inline text-[13px] break-all leading-relaxed"
                    style={{ color: 'var(--text)' }}
                  >
                    {wallet.address}
                  </div>
                  <div
                    className="mt-2 flex items-center gap-3 text-[11px]"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    <span>{shortAddr(wallet.address, 10, 8)}</span>
                    <button
                      onClick={copyAddress}
                      className="flex items-center gap-1"
                      style={{ color: 'var(--accent)' }}
                    >
                      <MIcon name="content_copy" size={12} />
                      {copied ? t('Copied') : t('Copy')}
                    </button>
                  </div>
                </div>
              </div>
              {(chainError || rpcDown) && (
                <div className="callout callout-danger text-xs flex items-start gap-2">
                  <MIcon name="cloud_off" size={14} />
                  <div className="flex-1">
                    <div className="font-medium">{t('Cannot reach Solana devnet')}</div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      {t('The balance may be out of date. No endpoint answered')}
                      {chainError ? <>: <span className="mono-inline">{t(chainError)}</span></> : t('. Check Settings.')}
                    </div>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-6">
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Current balance')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {wallet.balanceReadAt === undefined ? '—' : fmtSpendable(wallet.balanceDVPN)}{' '}
                    <span className="text-lg" style={{ color: 'var(--text-muted)' }}>
                      tDVPN
                    </span>
                    <span className="text-sm ms-2" style={{ color: 'var(--text-muted)' }}>
                      {t('and {balanceSOL} SOL', { balanceSOL: wallet.balanceReadAt === undefined ? '—' : fmtSpendable(wallet.balanceSOL ?? 0, 9) })}
                    </span>
                  </div>
                </div>
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Recommended for deploy')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {rich('1 tDVPN + 0.06 SOL <0>per node</0>', undefined, [<span className="text-lg" style={{ color: 'var(--text-muted)' }} />])}
                  </div>
                </div>
              </div>
              <div
                className="text-xs leading-relaxed px-3 py-2.5"
                style={{
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                  color: 'var(--text-muted)',
                }}
              >
                {rich('<0>How it works.</0> This wallet funds each new node (a 1 tDVPN bond plus SOL for fees) and receives what your nodes earn. Each node has its own key, kept encrypted in this app. When you deploy, you choose whether that key comes from your wallet phrase or gets its own 24 words.', undefined, [<b style={{ color: 'var(--text)' }} />])}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              className="btn btn-ghost"
              onClick={() => setMode('choose')}
            >
              <MIcon name="arrow_back" size={14} />
              {t('Back to selection')}
            </button>
            <div className="flex gap-2">
              <button
                className="btn btn-secondary"
                onClick={doRefresh}
                disabled={refreshing}
              >
                <MIcon name="refresh" size={14} />
                {refreshing ? t('Querying chain…') : t('Refresh balance')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => navigate({ name: 'overview' })}
              >
                {t('Proceed to dashboard')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function MnemonicReveal({
  mnemonic,
  copied,
  onCopy,
  confirmedBackup,
  onConfirm,
  onContinue,
}: {
  mnemonic: string;
  copied: boolean;
  onCopy: () => void | Promise<void>;
  confirmedBackup: boolean;
  onConfirm: (v: boolean) => void;
  onContinue: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const words = mnemonic.trim().split(/\s+/);
  // Q0297: Continue opens a check of a few words by position; a wrong or empty word keeps the card open.
  // Hooks: data-phrase-word="N" (tile), data-phrase-check, data-phrase-ask="N" (input, 1-based),
  // data-phrase-check-submit, data-phrase-wrong (error). The words are not in the DOM while the check shows.
  const [checking, setChecking] = useState(false);
  const [positions, setPositions] = useState<number[]>([]);
  const [answers, setAnswers] = useState<string[]>([]);
  const [wrong, setWrong] = useState<number[]>([]);

  if (checking) {
    return (
      <div className="card" data-phrase-check>
        <div className="card-header">
          <div className="card-title">{t('Check your recovery phrase')}</div>
        </div>
        <div className="card-body flex flex-col gap-4">
          <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {t('Enter these words from your written copy to confirm it is correct.')}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {positions.map((p, i) => (
              <div key={p}>
                <label className="field-label" htmlFor={`pw${p}`}>{t('Word {p}', { p: p + 1 })}</label>
                <input
                  id={`pw${p}`}
                  data-phrase-ask={p + 1}
                  aria-label={t('Word {p}', { p: p + 1 })}
                  className="field-input mono-inline"
                  aria-invalid={wrong.includes(p)}
                  value={answers[i] ?? ''}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => {
                    const next = [...answers];
                    next[i] = e.target.value;
                    setAnswers(next);
                    setWrong([]);
                  }}
                />
              </div>
            ))}
          </div>
          {wrong.length > 0 && (
            <div className="callout callout-danger text-xs" role="alert" data-phrase-wrong={wrong.map((p) => p + 1).join(',')}>
              {wrong.length === 1 ? t('Word {value} does not match. Check your copy, or show the phrase again.', { value: wrong[0] + 1 }) : t('Words {wrong} do not match. Check your copy, or show the phrase again.', { wrong: wrong.map((p) => p + 1).join(', ') })}
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <button className="btn btn-secondary" onClick={() => { setChecking(false); setWrong([]); }}>
              {t('Show the phrase again')}
            </button>
            <button
              className="btn btn-primary"
              data-phrase-check-submit
              onClick={() => {
                const bad = wrongPhraseWords(mnemonic, positions, answers);
                if (bad.length) setWrong(bad);
                else onContinue();
              }}
            >
              {t('Check')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="card"
      style={{
        borderColor: 'color-mix(in srgb, var(--yellow) 45%, var(--border))',
      }}
    >
      <div className="card-header">
        <div
          className="card-title flex items-center gap-2"
          style={{ color: 'var(--yellow)' }}
        >
          <MIcon name="warning" size={18} />
          {t('Record your recovery phrase')}
        </div>
        <span
          className="text-[11px] uppercase tracking-wider px-2 py-1 rounded"
          style={{
            background: 'color-mix(in srgb, var(--yellow) 14%, transparent)',
            border: '1px solid color-mix(in srgb, var(--yellow) 35%, transparent)',
            color: 'var(--yellow)',
          }}
        >
          {t('Displayed only once')}
        </span>
      </div>
      <div className="card-body flex flex-col gap-4">
        <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {t('Write these {words} words down in order. Anyone with them can spend your funds. They are shown once.', { words: words.length })}
        </p>

        <div className="relative">
          <div
            className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2"
            style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-md)',
              padding: '14px',
              filter: revealed ? 'none' : 'blur(8px)',
              transition: 'filter 200ms ease',
              userSelect: revealed ? 'auto' : 'none',
              pointerEvents: revealed ? 'auto' : 'none',
            }}
          >
            {words.map((word, i) => (
              <div
                key={`${i}-${word}`}
                data-phrase-word={i + 1}
                className="flex items-center gap-2 px-2.5 py-2"
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm, 8px)',
                }}
              >
                <span
                  className="tabular-nums text-[11px] font-medium"
                  style={{ color: 'var(--text-dim)', minWidth: '1.5rem' }}
                >
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span
                  className="font-mono text-[13px] truncate"
                  style={{ color: 'var(--text)' }}
                >
                  {word}
                </span>
              </div>
            ))}
          </div>

          {!revealed && (
            <button
              type="button"
              onClick={() => setRevealed(true)}
              className="absolute inset-0 flex flex-col items-center justify-center gap-2"
              style={{
                background: 'color-mix(in srgb, var(--bg) 55%, transparent)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text)',
              }}
            >
              <MIcon name="visibility" size={22} />
              <span className="text-sm font-medium">{t('Click to reveal phrase')}</span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {t('Make sure no one can see your screen')}
              </span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            className="btn btn-secondary text-xs"
            onClick={() => void onCopy()}
            disabled={!revealed}
          >
            <MIcon name="content_copy" size={14} />
            {copied ? t('Copied') : t('Copy phrase')}
          </button>
          {revealed && (
            <button
              className="btn btn-ghost text-xs"
              onClick={() => setRevealed(false)}
              title={t('Hide the phrase')}
            >
              <MIcon name="visibility_off" size={14} />
              {t('Hide')}
            </button>
          )}
          <span
            className="text-[11px] ms-auto"
            style={{ color: 'var(--text-dim)' }}
          >
            {t('{words} words, BIP-39', { words: words.length })}
          </span>
        </div>

        <label
          className="flex items-start gap-2 text-sm cursor-pointer select-none"
          style={{ color: 'var(--text)' }}
        >
          <input
            type="checkbox"
            checked={confirmedBackup}
            onChange={(e) => onConfirm(e.target.checked)}
            className="h-4 w-4 mt-0.5 flex-shrink-0"
          />
          <span className="leading-snug">
            {t('I saved my recovery phrase. Without it, the wallet cannot be recovered.')}
          </span>
        </label>

        <div className="flex justify-end">
          <button
            className="btn btn-primary"
            disabled={!confirmedBackup}
            onClick={() => {
              if (!positions.length) setPositions(pickCheckPositions(words.length));
              setAnswers([]);
              setChecking(true);
            }}
          >
            {t('Continue')}
            <MIcon name="arrow_forward" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

function ChoiceCard({
  icon,
  title,
  desc,
  cta,
  ctaIcon,
  onClick,
  busy,
  secondary,
  tone = 'accent',
}: {
  icon: string;
  title: string;
  desc: string;
  cta: string;
  ctaIcon: string;
  onClick: () => void;
  busy: boolean;
  secondary?: boolean;
  tone?: 'accent' | 'muted';
}) {
  const isAccent = tone === 'accent';
  const tileBg = isAccent
    ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
    : 'color-mix(in srgb, var(--text-muted) 10%, transparent)';
  const tileBorder = isAccent
    ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)'
    : '1px solid var(--border)';
  const tileColor = isAccent ? 'var(--accent)' : 'var(--text-muted)';
  return (
    <div className="card flex flex-col h-full">
      <div className="card-body flex flex-col items-center text-center flex-1 gap-5 p-6">
        <div
          className="rounded-2xl grid place-items-center"
          style={{
            height: 88,
            width: 88,
            background: tileBg,
            border: tileBorder,
            color: tileColor,
          }}
        >
          <MIcon name={icon} size={44} />
        </div>
        <div className="flex flex-col gap-2 items-center">
          <div className="text-xl font-medium leading-tight" style={{ color: 'var(--text)' }}>
            {title}
          </div>
          <p className="text-sm leading-relaxed max-w-xs" style={{ color: 'var(--text-muted)' }}>
            {desc}
          </p>
        </div>
        <div className="flex-1" />
        <button
          onClick={onClick}
          disabled={busy}
          className={`btn ${secondary ? 'btn-secondary' : 'btn-primary'} w-full`}
        >
          <MIcon name={ctaIcon} size={14} />
          {cta}
        </button>
      </div>
    </div>
  );
}
