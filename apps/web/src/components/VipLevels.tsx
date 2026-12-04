import type { CSSProperties, ReactNode } from 'react';
import { nextVipTier, VIP_TIERS, vipTierFor, type VipTier, type VipTierId } from '@traderoom/shared';
import { formatMoney } from '../lib/format';
import { useSessionData } from '../lib/session-data';
import { Dialog } from './Dialog';
import { cx } from './ui';

/** Tier colours: the card's top edge and the level's name. */
const TIER_COLORS: Record<VipTierId, { edge: string; text: string }> = {
  regular: { edge: '#dfe4ee', text: 'text-[#c9cde0]' },
  gold: { edge: '#f0a92e', text: 'text-[#ffb547]' },
  platinum: { edge: '#bfe6ff', text: 'text-[#9cc8ff]' },
  pro: { edge: '#b45cff', text: 'text-[#c88bff]' },
  ultra: { edge: '#ffd84a', text: 'text-[#f3e3a0]' },
};

const VIP_BANNER = '/vip/operacao-vip.webp';

/** Badge artwork per level, in public/vip/badges. */
const BADGE_ART: Record<VipTierId, string> = {
  regular: '/vip/badges/regular.webp',
  gold: '/vip/badges/gold.webp',
  platinum: '/vip/badges/platinum.webp',
  pro: '/vip/badges/pro.webp',
  ultra: '/vip/badges/ultra.webp',
};

/** Every image of the VIP dialog, preloaded by AppShell so it opens with them drawn. */
export const VIP_IMAGES: readonly string[] = [VIP_BANNER, ...Object.values(BADGE_ART)];

/** The level's colour, for rings and highlights around the client's avatar. */
export function vipColor(tier: VipTier): string {
  return TIER_COLORS[tier.id].edge;
}

/**
 * The client's avatar dressed for their VIP level: a spinning glowing ring in the level's colour
 * and the level's badge pinned to the corner. `badge` sizes the badge.
 */
export function VipAvatar({ children, badge = 'size-7' }: { children: ReactNode; badge?: string }) {
  const balance = useRealBalance();
  if (balance === null) return <>{children}</>;
  const tier = vipTierFor(balance);
  return (
    <span className="relative inline-flex shrink-0" title={`Nível ${tier.name}`}>
      <span className="vip-ring" style={{ '--vip': vipColor(tier) } as CSSProperties}>
        {children}
      </span>
      <VipBadge tier={tier} className={cx('vip-badge-pop absolute -right-2 -bottom-1.5', badge)} />
    </span>
  );
}

export function VipBadge({ tier, className = 'size-12' }: { tier: VipTier; className?: string }) {
  return <img src={BADGE_ART[tier.id]} alt="" width={256} height={256} className={cx(className, 'object-contain')} />;
}

/** The real balance, or null while it loads (the level only follows the real account). */
export function useRealBalance(): number | null {
  const { accounts } = useSessionData();
  if (accounts.status !== 'ready') return null;
  return accounts.data.find((a) => a.account === 'real')?.balanceCents ?? 0;
}

export function VipDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const balance = useRealBalance();
  const current = vipTierFor(balance ?? 0);
  const next = nextVipTier(current);
  const top = VIP_TIERS.at(-1) as VipTier;
  const progress = next
    ? Math.min(1, Math.max(0, ((balance ?? 0) - current.minBalanceCents) / (next.minBalanceCents - current.minBalanceCents)))
    : 1;

  return (
    <Dialog open={open} title="Nível VIP" onClose={onClose} wide closeButton>
      {/* The banner carries its own headline; the text below is for screen readers. */}
      <figure className="overflow-hidden rounded-[16px]">
        <img src={VIP_BANNER} alt="" width={1672} height={616} className="block h-auto w-full" />
        <figcaption className="sr-only">
          Investidor VIP: quanto maior o seu saldo, mais você ganha em cada operação. Suba de nível e receba até +{top.bonusPct}% de
          retorno extra em todas as operações da conta real.
        </figcaption>
      </figure>

      <div className="flex items-center gap-4 rounded-card border border-border p-4">
        <VipBadge tier={current} className="size-14 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] text-muted">Seu nível agora</p>
          <p className="text-[18px] font-bold">Você é {current.name}</p>
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-field"
            role="progressbar"
            aria-label={next ? `Progresso até ${next.name}` : 'Nível máximo'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
          >
            <div className="h-full rounded-full bg-linear-to-r from-up to-warn" style={{ width: `${progress * 100}%` }} />
          </div>
          <p className="mt-1.5 text-[12px] text-muted">
            {balance === null ? (
              'Carregando saldo…'
            ) : next ? (
              <>
                Saldo <b className="text-text">{formatMoney(balance)}</b> de {formatMoney(next.minBalanceCents)}. Faltam{' '}
                <b className="text-warn">{formatMoney(next.minBalanceCents - balance)}</b> para virar {next.name}.
              </>
            ) : (
              <>
                Saldo <b className="text-text">{formatMoney(balance)}</b>. Você está no nível máximo.
              </>
            )}
          </p>
        </div>
      </div>

      <div>
        <h3 className="mb-3 text-[15px] font-bold">Os níveis da Kyden</h3>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {VIP_TIERS.map((t) => {
            const here = t.id === current.id;
            return (
              <li
                key={t.id}
                aria-current={here ? 'true' : undefined}
                className={cx(
                  'relative flex flex-col items-center rounded-card border px-2 pt-5 pb-3 text-center',
                  here ? 'border-text/60 bg-white/5' : 'border-border',
                )}
                style={{ borderTopColor: TIER_COLORS[t.id].edge, borderTopWidth: 2 }}
              >
                {here && (
                  <span className="absolute -top-2.5 rounded-full bg-muted px-2 text-[9px] leading-[18px] font-bold tracking-[0.06em] text-bg uppercase">
                    Você está aqui
                  </span>
                )}
                <VipBadge tier={t} className="size-16" />
                <p className={cx('mt-2 text-[15px] font-bold', TIER_COLORS[t.id].text)}>{t.name}</p>
                <p className="mt-1 text-[11px] text-muted">Saldo a partir de</p>
                <p className="text-[13px] font-bold">{formatMoney(t.minBalanceCents)}</p>
                <p className="mt-2 text-[11px] text-muted">
                  <b className="text-up">+{t.bonusPct}%</b> de retorno extra
                </p>
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-[12px] text-muted">
          Seu nível é atualizado pelo saldo da conta real no momento de cada operação. Conta demo não conta.
        </p>
      </div>
    </Dialog>
  );
}
