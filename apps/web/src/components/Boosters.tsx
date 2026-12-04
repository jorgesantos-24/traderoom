import { useEffect, useState } from 'react';
import type { BoosterView } from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import { clockLeft, reloadBoosters, setBoosters, useBoosters, useTicking } from '../lib/boosters';
import { formatMoney } from '../lib/format';
import { useSessionData } from '../lib/session-data';
import { cx, FormMessage, Spinner } from './ui';

export function BoltIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="currentColor">
      <path d="M13.5 2 4 13.5h6.5L9.5 22 20 9.5h-6.6L13.5 2z" />
    </svg>
  );
}

function Check() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 shrink-0 text-brand" fill="currentColor">
      <path d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm4.3 6.3-5.6 5.6-2.9-2.9-1.4 1.4 4.3 4.3 7-7-1.4-1.4z" />
    </svg>
  );
}

const pctLabel = (b: Pick<BoosterView, 'kind' | 'pct'>) => (b.kind === 'add' ? `+${b.pct}%` : `${b.pct}%`);

/** "US$" small, the dollars big, the cents small. */
function Price({ cents }: { cents: number }) {
  if (cents === 0) return <span className="text-[22px] leading-none font-black tracking-tight">Grátis</span>;
  const [int, dec] = (cents / 100).toFixed(2).split('.');
  return (
    <span className="flex items-start leading-none font-black">
      <span className="mt-0.5 mr-0.5 text-[11px] font-bold opacity-80">US$</span>
      <span className="text-[30px] tracking-tight">{Number(int).toLocaleString('pt-BR')}</span>
      <span className="mt-0.5 text-[13px]">,{dec}</span>
    </span>
  );
}

function BoosterCard({ b, locked, onBought }: { b: BoosterView; locked: boolean; onBought(): void }) {
  const { refreshWallet } = useSessionData();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (locked) setConfirm(false);
  }, [locked]);

  const buy = async () => {
    setBusy(true);
    setError(null);
    try {
      setBoosters(await api.buyBooster(b.id));
      if (b.priceCents > 0) void refreshWallet();
      setConfirm(false);
      onBought();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível ativar o booster.');
      void reloadBoosters();
    } finally {
      setBusy(false);
    }
  };

  const disabledText = b.used ? 'Já utilizado' : locked ? 'Aguarde o booster ativo expirar' : null;
  const btn = 'w-full rounded-control py-2.5 text-[14px] font-bold transition';

  return (
    <li
      className={cx(
        'booster-card relative overflow-hidden rounded-[14px] border p-4',
        b.featured ? 'border-brand/60 shadow-[0_0_24px_-10px_var(--color-brand)]' : 'border-white/10',
      )}
    >
      {b.featured && (
        <span className="mb-2 inline-block rounded-md border border-brand/50 bg-brand/15 px-1.5 py-0.5 text-[10px] font-black tracking-wider text-brand uppercase">
          Popular
        </span>
      )}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-[17px] font-black tracking-wide uppercase">{b.name}</p>
          <span className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-warn px-2 py-0.5 text-[12px] font-black text-black">
            <BoltIcon className="size-3" />
            {pctLabel(b)}
          </span>
        </div>
        <Price cents={b.priceCents} />
      </div>
      <p className="mt-3 text-[12.5px] text-soft">
        {b.kind === 'add'
          ? `Aumente seu payout em ${b.pct}% por ${b.durationMin} min`
          : `Seu payout vai para ${b.pct}% por ${b.durationMin} min`}
      </p>
      <ul className="mt-2 flex flex-col gap-1.5 text-[12.5px]">
        <li className="flex items-center gap-2">
          <Check />
          {b.kind === 'add' ? `Seu payout aumenta ${b.pct}% em todos os ativos` : `Payout de ${b.pct}% em todos os ativos`}
        </li>
        <li className="flex items-center gap-2">
          <Check />
          Duração de {b.durationMin} min
        </li>
      </ul>
      <div className="mt-4">
        {disabledText ? (
          <button type="button" disabled className={cx(btn, 'cursor-not-allowed bg-white/10 text-muted')}>
            {disabledText}
          </button>
        ) : confirm ? (
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirm(false)}
              className={cx(btn, 'border border-white/20 hover:bg-white/5')}
            >
              Voltar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void buy()}
              className={cx(btn, 'bg-brand text-white hover:brightness-110')}
            >
              {busy ? <Spinner small /> : `Pagar ${formatMoney(b.priceCents)}`}
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => (b.priceCents === 0 ? void buy() : setConfirm(true))}
            className={cx(btn, 'bg-white text-[#111] hover:bg-white/90')}
          >
            {busy ? <Spinner small /> : b.priceCents === 0 ? 'Ativar grátis' : 'Comprar'}
          </button>
        )}
        {confirm && !disabledText && <p className="mt-2 text-center text-[11px] text-muted">O valor sai do seu saldo real.</p>}
        {error && (
          <div className="mt-2">
            <FormMessage tone="error">{error}</FormMessage>
          </div>
        )}
      </div>
    </li>
  );
}

/** The running booster: what it gives and the time left. */
export function ActiveBoosterBanner() {
  const data = useBoosters();
  const a = data?.active ?? null;
  const now = useTicking(a !== null);
  if (!a) return null;
  const end = Date.parse(a.endsAt);
  const total = end - Date.parse(a.startsAt);
  if (end <= now) return null;
  return (
    <div className="booster-active rounded-[14px] p-3.5 text-white">
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-white/20">
          <BoltIcon className="size-5" />
        </span>
        <div className="min-w-0">
          <p className="text-[14px] font-black">Booster ativo! {pctLabel(a)}</p>
          <p className="tabular text-[12px] opacity-90">
            {a.name} · Tempo restante: {clockLeft(end - now)}
          </p>
        </div>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/25">
        <div className="h-full rounded-full bg-white" style={{ width: `${Math.max(0, Math.min(1, (end - now) / total)) * 100}%` }} />
      </div>
    </div>
  );
}

/** Sidebar panel: the running booster, what boosters are, and the ones on sale. */
export function BoosterPanel() {
  const data = useBoosters();
  const [loaded, setLoaded] = useState(data !== null);
  useEffect(() => {
    void reloadBoosters().finally(() => setLoaded(true));
  }, []);
  const now = useTicking(data?.active != null);
  const locked = data?.active != null && Date.parse(data.active.endsAt) > now;

  return (
    <div className="flex flex-col gap-3">
      <ActiveBoosterBanner />
      <div className="rounded-[12px] border border-border bg-field/60 p-3">
        <p className="flex items-center gap-1.5 text-[13px] font-bold">
          <BoltIcon className="size-3.5 text-warn" /> O que são Boosters?
        </p>
        <p className="mt-1 text-[12px] leading-relaxed text-muted">
          Um booster aumenta o seu payout por alguns minutos nas operações da conta real. Uns somam ao payout do ativo; outros deixam o
          payout fixo, igual em qualquer ativo. Um booster por vez.
        </p>
      </div>
      {!data ? (
        loaded ? (
          <p className="px-1 text-[13px] text-muted">Não foi possível carregar os boosters.</p>
        ) : (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        )
      ) : data.boosters.length === 0 ? (
        <p className="px-1 text-[13px] text-muted">Nenhum booster disponível no momento.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {data.boosters.map((b) => (
            <BoosterCard key={b.id} b={b} locked={locked} onBought={() => {}} />
          ))}
        </ul>
      )}
    </div>
  );
}
