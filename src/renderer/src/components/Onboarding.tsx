import { useState } from 'react';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { t } from '../i18n';

/**
 * First-run onboarding overlay. 4 slides. Can be dismissed at any point.
 * Persisted via `settings.seenOnboarding`.
 */
export function Onboarding() {
  const { settings, saveSettings } = useApp();
  const [slide, setSlide] = useState(0);

  if (!settings || settings.seenOnboarding) return null;

  const done = async () => {
    await saveSettings({ seenOnboarding: true });
  };

  const slides = [
    {
      icon: 'vpn_key',
      title: t('Welcome to Sentinel Node Manager'),
      body: t('Run decentralized VPN nodes on the Sentinel network and earn tDVPN for the bandwidth you serve.'),
    },
    {
      icon: 'dns',
      title: t('Run a node here or on a server'),
      body: t('The app sets up the node in Docker, on this computer or any server you reach over SSH, and handles keys, settings and restarts.'),
    },
    {
      icon: 'account_balance_wallet',
      title: t('One wallet, many nodes'),
      body: t('Your wallet holds SOL for fees and tDVPN for bonds and earnings. Withdraw any node\'s earnings to it in one click.'),
    },
    {
      icon: 'savings',
      title: t('Fund your wallet: 1 tDVPN and 0.06 SOL per node'),
      body: t('Each node locks a 1 tDVPN bond, returned when you remove it, and uses about 0.06 SOL for fees. Find your address on the Wallet page and send devnet SOL and tDVPN to it.'),
    },
  ] as const;

  const s = slides[slide];

  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-bg/90 backdrop-blur-md no-drag">
      <div className="card-elev w-[520px] max-w-[92vw] p-8">
        <div className="flex items-center gap-3">
          <div className="h-12 w-12 rounded-xl bg-accent/15 border border-accent/30 grid place-items-center text-accent">
            <MIcon name={s.icon} size={26} />
          </div>
          <div className="text-xs uppercase tracking-wider text-text-dim">
            {t('Step {slide} of {slides}', { slide: slide + 1, slides: slides.length })}
          </div>
        </div>

        <h2 className="mt-5 text-2xl font-medium text-text">{t(s.title)}</h2>
        <p className="mt-2 text-sm text-text-muted leading-relaxed">{t(s.body)}</p>

        <div className="mt-8 flex items-center justify-between">
          <div className="flex gap-1.5">
            {slides.map((_, i) => (
              <div
                key={i}
                className={`h-1.5 rounded-full transition-all ${
                  i === slide ? 'bg-accent w-6' : 'bg-border w-1.5'
                }`}
              />
            ))}
          </div>
          <div className="flex gap-2">
            <button className="btn btn-ghost" onClick={done}>
              {t('Skip')}
            </button>
            {slide < slides.length - 1 ? (
              <button className="btn btn-primary" onClick={() => setSlide(slide + 1)}>
                {t('Next')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            ) : (
              <button className="btn btn-primary" onClick={done}>
                {t('Get started')}
                <MIcon name="check" size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
