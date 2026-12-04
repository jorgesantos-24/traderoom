import { useEffect, useState } from 'react';
import { BONUS_REAL_TILT_PP, couponBonusCents, type CouponsResponse, type CouponView } from '@traderoom/shared';
import { api } from '../lib/api';
import { requestDeposit } from '../lib/deposit-intent';
import { formatDateTime, formatMoney } from '../lib/format';
import { Dialog } from './Dialog';
import { cx } from './ui';

/** The coupons the client can pick, loaded while `open`. */
export function useCoupons(open: boolean): CouponsResponse | null {
  const [data, setData] = useState<CouponsResponse | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api.coupons().then(
      (d) => alive && setData(d),
      () => alive && setData(null),
    );
    return () => {
      alive = false;
    };
  }, [open]);
  return data;
}

/** Why the client cannot use `code` now, judged from the list (the server has the final word). */
export function couponProblem(data: CouponsResponse | null, code: string): string | null {
  if (!data) return null;
  if (data.hasOpenBonus) return 'Você já tem um bônus aberto. Conclua, transfira ou cancele o bônus atual antes de usar outro cupom.';
  const c = data.coupons.find((x) => x.code === code);
  if (!c) return 'Cupom não encontrado.';
  if (c.used) return 'Este cupom já foi utilizado e não vai gerar novo bônus.';
  return null;
}

/** Deposit dialog: the code field, or the applied coupon with the bonus this deposit earns. */
export function CouponBox({
  data,
  code,
  onChange,
  depositUsdCents,
}: {
  data: CouponsResponse | null;
  code: string | null;
  onChange(code: string | null): void;
  depositUsdCents: number | null;
}) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const coupon = code ? data?.coupons.find((c) => c.code === code) : undefined;

  if (code && coupon) {
    const bonus = depositUsdCents === null ? 0 : couponBonusCents(coupon, depositUsdCents);
    const below = depositUsdCents !== null && depositUsdCents < coupon.minDepositCents;
    return (
      <div className="rounded-card border border-warn/50 bg-[linear-gradient(135deg,rgb(255_190_60/0.16),rgb(255_190_60/0.04))] p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[13px] font-bold text-warn">
            🎁 Cupom {coupon.code} aplicado · +{coupon.pct}%
          </p>
          <button type="button" onClick={() => onChange(null)} className="text-[12px] text-muted underline hover:text-text">
            Remover cupom
          </button>
        </div>
        {below ? (
          <p className="mt-1 text-[12px] text-down">
            Deposite pelo menos {formatMoney(coupon.minDepositCents)} para ganhar o bônus deste cupom.
          </p>
        ) : (
          <p className="mt-1 text-[13px]">
            Você ganha <b className="text-warn">{formatMoney(bonus)}</b> de bônus
            {bonus >= coupon.maxBonusCents ? ' (o máximo deste cupom)' : ''}.
          </p>
        )}
        <p className="mt-1 text-[11px] text-muted">
          O bônus vai para a carteira bônus. Para transferir para a carteira real, opere {coupon.rolloverMultiplier}x o valor do bônus
          na conta real.
        </p>
      </div>
    );
  }

  if (!editing) {
    return (
      <button type="button" onClick={() => setEditing(true)} className="self-start text-[13px] font-semibold text-warn hover:underline">
        🎁 Tem um código promocional?
      </button>
    );
  }

  const apply = () => {
    const c = typed.trim().toUpperCase();
    if (!c) return;
    const why = couponProblem(data, c);
    setError(why);
    if (!why) onChange(c);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-2">
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              apply();
            }
          }}
          placeholder="Inserir código promocional"
          aria-label="Código promocional"
          className="min-w-0 flex-1 rounded-control border border-border bg-field px-3 py-2 text-sm uppercase placeholder:normal-case"
        />
        <button
          type="button"
          onClick={apply}
          className="rounded-control border border-warn/60 px-3 text-[13px] font-bold text-warn hover:bg-warn/10"
        >
          Aplicar cupom
        </button>
      </div>
      {error && <p className="text-[12px] text-down">{error}</p>}
    </div>
  );
}

function CouponCard({ c, onPick }: { c: CouponView; onPick(): void }) {
  return (
    <li
      className={cx(
        'relative flex flex-col items-center rounded-[14px] border px-3 pt-5 pb-3 text-center transition-transform hover:-translate-y-0.5',
        c.featured
          ? 'promo-featured border-warn bg-[linear-gradient(180deg,rgb(255_190_60/0.22),rgb(255_190_60/0.04))]'
          : 'border-white/10 bg-white/[0.03]',
      )}
    >
      {c.featured && (
        <span className="absolute -top-3 rounded-full bg-warn px-3 py-0.5 text-[10px] font-extrabold tracking-[0.08em] text-[#1a1205] uppercase">
          🔥 Mais popular
        </span>
      )}
      <p className="text-[11px] font-bold tracking-[0.12em] text-muted uppercase">Bônus</p>
      <p className="promo-pct tabular text-[42px] leading-none font-black">+{c.pct}%</p>
      <dl className="mt-3 grid w-full gap-2 text-[12px]">
        {[
          ['Depósito mínimo', formatMoney(c.minDepositCents), ''],
          ['Bônus máximo', formatMoney(c.maxBonusCents), 'text-warn'],
          ['Volume para sacar', `${c.rolloverMultiplier}x o bônus`, ''],
        ].map(([label, value, tone]) => (
          <div key={label} className="rounded-control bg-black/25 px-2 py-1.5">
            <dt className="text-[10px] tracking-[0.04em] text-muted uppercase">{label}</dt>
            <dd className={cx('tabular text-[14px] font-bold', tone)}>{value}</dd>
          </div>
        ))}
      </dl>
      <button
        type="button"
        onClick={onPick}
        disabled={c.used}
        className={cx(
          'mt-4 w-full rounded-control py-2.5 text-[14px] font-extrabold disabled:cursor-not-allowed disabled:opacity-50',
          c.featured ? 'bg-warn text-[#1a1205] hover:brightness-110' : 'bg-up text-white hover:brightness-110',
        )}
      >
        {c.used ? 'Já usado' : 'Quero esse'}
      </button>
    </li>
  );
}

/** Shown once per load of the platform: every time it is opened or reloaded, not on each page change. */
let shownThisLoad = false;

/**
 * Popup on entering the platform: the deposit bonuses to pick from. Every time the platform is
 * opened, but not while the client has a bonus open; picking one opens the deposit with that coupon applied.
 */
export function PromoBonusPopup({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const [rules, setRules] = useState(false);
  const [data, setData] = useState<CouponsResponse | null>(null);

  useEffect(() => {
    if (shownThisLoad) return;
    let alive = true;
    api.coupons().then(
      (d) => {
        if (!alive || d.hasOpenBonus || !d.coupons.some((c) => !c.used)) return;
        setData(d);
        setOpen(true);
        shownThisLoad = true;
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [userId]);

  if (!data) return null;
  const top = Math.max(...data.coupons.map((c) => c.pct));
  const pick = (c: CouponView) => {
    setOpen(false);
    requestDeposit(c.code);
  };

  return (
    <Dialog open={open} title="Bônus de depósito" onClose={() => setOpen(false)} wide closeButton>
      <section className="promo-hero relative overflow-hidden rounded-[16px] px-6 py-5 text-center">
        <p className="text-[12px] font-extrabold tracking-[0.2em] text-warn uppercase">Oferta por tempo limitado</p>
        <h3 className="mt-1.5 text-[26px] leading-tight font-black sm:text-[30px]">
          Escolha seu bônus e multiplique
          <br />
          seu depósito em até <span className="promo-pct">{top}%</span>
        </h3>
        <p className="mt-2 text-[14px] text-soft">Quanto maior o depósito, maior o bônus. Escolha abaixo e deposite via Pix.</p>
      </section>

      <ul className={cx('grid gap-3 pt-2', data.coupons.length >= 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3')}>
        {data.coupons.map((c) => (
          <CouponCard key={c.code} c={c} onPick={() => pick(c)} />
        ))}
      </ul>

      {rules && (
        <ul className="list-disc space-y-1 rounded-card border border-border p-4 pl-8 text-[12px] leading-relaxed text-muted">
          <li>O bônus é calculado sobre o valor do depósito em dólar, limitado ao bônus máximo de cada opção.</li>
          <li>
            O bônus vai para a carteira bônus e aparece somado ao saldo real no topo; os valores separados ficam em Detalhes de Saldo.
          </li>
          <li>
            Com bônus ativo, cada entrada usa as duas carteiras: a parte do saldo real é a proporção dele no saldo total mais{' '}
            {BONUS_REAL_TILT_PP} pontos, e o resultado (ganho ou devolução) volta na mesma proporção.
          </li>
          <li>
            O saque fica bloqueado até você operar na conta real o volume indicado em cada opção (de 60x a 120x o bônus). Depois, o
            saldo bônus pode ser transferido para a carteira real.
          </li>
          <li>Só um bônus aberto por vez. O cancelamento do bônus pode ser feito a qualquer momento, porém é irreversível.</li>
          <li>Cada cupom pode ser usado uma vez por cliente. Depósitos estornados cancelam o bônus.</li>
          {data.coupons.some((c) => c.validUntil) && (
            <li>
              Validade:{' '}
              {data.coupons
                .filter((c) => c.validUntil)
                .map((c) => `+${c.pct}% até ${formatDateTime(c.validUntil as string)}`)
                .join(', ')}
              .
            </li>
          )}
        </ul>
      )}

      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={() => setRules((v) => !v)} className="text-[13px] text-muted underline hover:text-text">
          {rules ? 'Esconder regras' : 'Ver regras'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="text-[13px] text-muted hover:text-text">
          Agora não
        </button>
      </div>
    </Dialog>
  );
}
