import { useEffect, useState } from 'react';
import {
  BONUS_REAL_TILT_PP,
  BONUS_ROLLOVER,
  WELCOME_BONUS_TIERS,
  type BonusState,
  type BonusStatus,
  type BonusView,
} from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import { requestDeposit } from '../lib/deposit-intent';
import { formatDateTime, formatMoney } from '../lib/format';
import { useHideBalances } from '../lib/hide-balance';
import { useSessionData } from '../lib/session-data';
import { Card, cx, FormMessage, Spinner } from './ui';

const STATUS_LABEL: Record<BonusStatus, string> = {
  active: 'Ativo',
  completed: 'Concluído',
  transferred: 'Transferido',
  cancelled: 'Cancelado',
};

const STATUS_TONE: Record<BonusStatus, string> = {
  active: 'bg-warn/15 text-warn',
  completed: 'bg-up/15 text-up',
  transferred: 'bg-white/10 text-soft',
  cancelled: 'bg-down/15 text-down',
};

const WARNING =
  'Com bônus ativo, o saque fica bloqueado até a conclusão do volume de negociação. O cancelamento do bônus pode ser solicitado a qualquer momento, porém é irreversível.';

/** The client's bonuses, loaded while `open`; `reload` after changing them. */
export function useBonusState(open: boolean) {
  const [state, setState] = useState<BonusState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api.bonus().then(
      (s) => {
        setState(s);
        setError(null);
      },
      (err: unknown) => setError(err instanceof ApiError ? err.message : 'Não foi possível atualizar os detalhes dos saldos.'),
    );
  useEffect(() => {
    if (open) void load();
  }, [open]);
  return { state, setState, error, reload: load };
}

/** Deposit dialog: a referred client who has not deposited yet sees what the first deposit earns. */
export function WelcomeBonusOffer({ state }: { state: BonusState | null }) {
  if (!state?.eligible) return null;
  return (
    <div className="rounded-card border border-up/40 bg-up/10 p-3 text-sm">
      <p className="font-bold text-up">🎁 Bônus de boas-vindas no primeiro depósito</p>
      <ul className="mt-1.5 grid grid-cols-3 gap-2 text-center">
        {WELCOME_BONUS_TIERS.map((t) => (
          <li key={t.pct} className="rounded-control bg-black/20 px-2 py-1.5">
            <b className="block text-[16px] text-up">+{t.pct}%</b>
            <span className="text-[11px] text-muted">a partir de {formatMoney(t.minCents)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[12px] text-muted">
        O bônus vai para a sua carteira bônus e pode ser usado nas operações. Depois de operar {BONUS_ROLLOVER}x o valor do bônus na conta
        real, ele pode ser transferido para a carteira real.
      </p>
    </div>
  );
}

function GiftIcon({ className = 'size-5' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    >
      <rect x="3.5" y="8" width="17" height="4" rx="1" />
      <path d="M5 12v8h14v-8M12 8v12M12 8c-1.5-3.5-5.5-4-5.5-1.5S10 8 12 8zm0 0c1.5-3.5 5.5-4 5.5-1.5S14 8 12 8z" />
    </svg>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-0 rounded-control border border-border bg-field/60 px-3 py-2.5">
      <p className="text-[11px] tracking-wide text-muted uppercase">{label}</p>
      <p className={cx('tabular mt-0.5 truncate text-[15px] font-bold', tone)}>{value}</p>
    </div>
  );
}

/** Rollover progress as a ring, the percentage in the middle. */
function ProgressRing({ value }: { value: number }) {
  const r = 52;
  const len = 2 * Math.PI * r;
  return (
    <div className="relative grid size-[136px] shrink-0 place-items-center">
      <svg viewBox="0 0 120 120" className="absolute inset-0 -rotate-90" aria-hidden="true">
        <defs>
          <linearGradient id="bonus-ring" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--color-up)" />
            <stop offset="100%" stopColor="var(--color-warn)" />
          </linearGradient>
        </defs>
        <circle cx="60" cy="60" r={r} fill="none" stroke="currentColor" strokeWidth="10" className="text-field" />
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          stroke="url(#bonus-ring)"
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={`${len * value} ${len}`}
        />
      </svg>
      <div className="relative text-center">
        <p className="tabular text-[26px] leading-none font-black">{Math.floor(value * 100)}%</p>
        <p className="mt-1 text-[11px] text-muted">concluído</p>
      </div>
    </div>
  );
}

function CurrentBonus({ b, onChanged }: { b: BonusView; onChanged(s: BonusState): void }) {
  const { refreshWallet } = useSessionData();
  const hide = useHideBalances();
  const [confirm, setConfirm] = useState<'cancel' | 'transfer' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const progress = Math.min(1, b.wageredCents / b.rolloverTargetCents);
  const left = Math.max(0, b.rolloverTargetCents - b.wageredCents);
  const multiplier = b.amountCents > 0 ? Math.round(b.rolloverTargetCents / b.amountCents) : 0;

  const run = async (what: 'cancel' | 'transfer') => {
    setBusy(true);
    setError(null);
    try {
      onChanged(what === 'cancel' ? await api.cancelBonus() : await api.transferBonus());
      void refreshWallet();
      setConfirm(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="grid size-9 place-items-center rounded-control bg-warn/15 text-warn">
          <GiftIcon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold">{b.couponCode ? `Bônus de depósito +${b.pct}%` : `Bônus de boas-vindas +${b.pct}%`}</p>
          <p className="text-[12px] text-muted">
            {b.couponCode ? `Cupom ${b.couponCode} · ` : ''}Ativado em {formatDateTime(b.createdAt)}
          </p>
        </div>
        <span className={cx('rounded-full px-2.5 py-1 text-[11px] font-bold', STATUS_TONE[b.status])}>{STATUS_LABEL[b.status]}</span>
      </div>

      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-center">
        <ProgressRing value={progress} />
        <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
          {b.status === 'active' ? (
            <div>
              <p className="text-[11px] font-semibold tracking-[0.08em] text-muted uppercase">Falta para finalizar o bônus</p>
              <p className="tabular text-[32px] leading-tight font-black text-warn">{formatMoney(left)}</p>
              <p className="text-[12px] text-muted">
                em operações na conta real · meta de {multiplier}x o bônus ({formatMoney(b.rolloverTargetCents)})
              </p>
            </div>
          ) : (
            <div>
              <p className="text-[11px] font-semibold tracking-[0.08em] text-up uppercase">Volume concluído</p>
              <p className="text-[20px] leading-tight font-black">Seu bônus está liberado</p>
              <p className="text-[12px] text-muted">Transfira o saldo bônus para a carteira real e ele fica disponível para saque.</p>
            </div>
          )}
          <div
            className="h-2 overflow-hidden rounded-full bg-field"
            role="progressbar"
            aria-label="Volume de negociação"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
          >
            <div className="h-full rounded-full bg-linear-to-r from-up to-warn" style={{ width: `${progress * 100}%` }} />
          </div>
          <p className="tabular text-[12px] text-muted">
            {formatMoney(b.wageredCents)} de {formatMoney(b.rolloverTargetCents)} em volume
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <Stat label="Valor do bônus" value={formatMoney(b.amountCents)} />
        <Stat label="Saldo bônus" value={hide.money(b.balanceCents)} tone="text-warn" />
        <Stat label="Volume feito" value={formatMoney(b.wageredCents)} />
        <Stat label="Volume restante" value={formatMoney(left)} />
      </div>

      {b.status === 'active' && (
        <div className="flex gap-3 rounded-control border border-border bg-field/40 p-3.5 text-[12px] leading-relaxed text-soft">
          <span
            aria-hidden="true"
            className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-warn/20 text-[11px] font-black text-warn"
          >
            i
          </span>
          <p>
            {WARNING} Cada entrada usa as duas carteiras: a parte do saldo real é a proporção dele no saldo total mais {BONUS_REAL_TILT_PP}{' '}
            pontos, e o resultado volta na mesma proporção.
          </p>
        </div>
      )}
      {error && <FormMessage tone="error">{error}</FormMessage>}

      {confirm ? (
        <div className="flex flex-col gap-3 rounded-control border border-border p-4">
          <p className="text-[14px] font-semibold">
            {confirm === 'cancel'
              ? 'Tem certeza que deseja cancelar esse bônus?'
              : `Transferir ${formatMoney(b.balanceCents)} da carteira bônus para a carteira real?`}
          </p>
          {confirm === 'cancel' && (
            <p className="text-[12px] text-muted">O saldo bônus de {formatMoney(b.balanceCents)} será perdido. Não dá para desfazer.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirm(null)}
              className="rounded-control border border-border px-5 py-2.5 text-[14px] font-bold hover:bg-white/5"
            >
              Voltar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(confirm)}
              className={cx(
                'rounded-control px-5 py-2.5 text-[14px] font-bold text-white disabled:opacity-60',
                confirm === 'cancel' ? 'bg-down hover:brightness-110' : 'bg-up hover:brightness-110',
              )}
            >
              {busy ? 'Aguarde…' : confirm === 'cancel' ? 'Cancelar bônus' : 'Confirmar transferência'}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          {b.status === 'active' ? (
            <button
              type="button"
              onClick={() => setConfirm('cancel')}
              className="rounded-control border border-down/50 px-4 py-2 text-[13px] font-bold text-down hover:bg-down/10"
            >
              Cancelar bônus
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setConfirm('transfer')}
              className="rounded-control bg-up px-5 py-2.5 text-[14px] font-bold text-white hover:brightness-110"
            >
              Transferir para carteira real
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Wallet page, real account: the total balance split into real and bonus. */
export function WalletBalances() {
  const { wallet } = useSessionData();
  const hide = useHideBalances();
  if (wallet.status !== 'ready') return null;
  const real = Math.max(0, wallet.data.balanceCents);
  const bonus = Math.max(0, wallet.data.bonusCents);
  const total = real + bonus;
  const realPct = total > 0 ? (real / total) * 100 : 100;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <dd className="tabular text-4xl font-bold tracking-tight" data-testid="wallet-balance">
            {hide.money(total)}
          </dd>
          {bonus > 0 && <p className="mt-1 text-[12px] text-muted">Saldo real + carteira bônus</p>}
        </div>
      </div>
      <div>
        <div className="flex h-2 overflow-hidden rounded-full bg-field" aria-hidden="true">
          <div className="h-full bg-up" style={{ width: `${realPct}%` }} />
          {bonus > 0 && <div className="h-full bg-warn" style={{ width: `${100 - realPct}%` }} />}
        </div>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-1.5 size-2.5 shrink-0 rounded-full bg-up" />
            <div>
              <p className="text-[12px] text-muted">Saldo real</p>
              <p className="tabular text-[17px] font-bold text-up">{hide.money(real)}</p>
            </div>
          </div>
          <div className="flex items-start gap-2.5">
            <span className="mt-1.5 size-2.5 shrink-0 rounded-full bg-warn" />
            <div>
              <p className="text-[12px] text-muted">Carteira bônus</p>
              <p className="tabular text-[17px] font-bold text-warn">{hide.money(bonus)}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Wallet page: the open bonus with its rollover, or how to get one, and past bonuses. */
export function BonusSection() {
  const { state, setState, error, reload } = useBonusState(true);
  const past = state?.history.filter((b) => b.id !== state.current?.id) ?? [];

  return (
    <Card aria-labelledby="bonus-title" className="overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-border px-5 py-3">
        <h2 id="bonus-title" className="text-base font-semibold">
          Bônus
        </h2>
        <span className="text-xs text-muted">Carteira bônus, volume de negociação e histórico.</span>
      </div>
      <div className="p-5">
        {error ? (
          <div className="flex flex-col items-start gap-2">
            <FormMessage tone="error">{error}</FormMessage>
            <button type="button" onClick={() => void reload()} className="text-[13px] text-soft underline">
              Tentar novamente
            </button>
          </div>
        ) : !state ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : state.current ? (
          <CurrentBonus b={state.current} onChanged={setState} />
        ) : state.eligible ? (
          <WelcomeBonusOffer state={state} />
        ) : (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-warn/15 text-warn">
              <GiftIcon className="size-6" />
            </span>
            <div>
              <p className="text-[15px] font-semibold">Você não possui bônus ativo</p>
              <p className="mt-1 text-[13px] text-muted">Deposite com um cupom promocional e ganhe até +500% de bônus.</p>
            </div>
            <button
              type="button"
              onClick={() => requestDeposit()}
              className="rounded-control border border-warn/50 bg-warn/10 px-5 py-2 text-[13px] font-bold text-warn hover:bg-warn/20"
            >
              Depositar com bônus
            </button>
          </div>
        )}
      </div>

      {past.length > 0 && (
        <div className="border-t border-border">
          <h3 className="px-5 pt-3 pb-1 text-[12px] font-semibold tracking-wide text-muted uppercase">Histórico de bônus</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] tracking-wider text-muted uppercase">
                <tr>
                  <th scope="col" className="px-5 py-2 font-medium">
                    Bônus
                  </th>
                  <th scope="col" className="px-5 py-2 font-medium">
                    Valor
                  </th>
                  <th scope="col" className="px-5 py-2 font-medium">
                    Encerrado em
                  </th>
                  <th scope="col" className="px-5 py-2 text-right font-medium">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {past.map((b) => (
                  <tr key={b.id} className="border-t border-border">
                    <td className="px-5 py-2.5 font-semibold">
                      +{b.pct}%{b.couponCode ? <span className="ml-1.5 font-normal text-muted">{b.couponCode}</span> : null}
                    </td>
                    <td className="tabular px-5 py-2.5">{formatMoney(b.amountCents)}</td>
                    <td className="tabular px-5 py-2.5 text-muted">{b.endedAt ? formatDateTime(b.endedAt) : '—'}</td>
                    <td className="px-5 py-2.5 text-right">
                      <span className={cx('rounded-full px-2 py-0.5 text-[11px] font-bold', STATUS_TONE[b.status])}>
                        {STATUS_LABEL[b.status]}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}

/** Withdrawal dialog: while a bonus is active, says why the withdrawal is held. */
export function BonusWithdrawNotice({ state, onOpenDetails }: { state: BonusState | null; onOpenDetails?(): void }) {
  const b = state?.current;
  if (!b || b.status !== 'active') return null;
  const left = Math.max(0, b.rolloverTargetCents - b.wageredCents);
  return (
    <div className="flex flex-col gap-1.5 rounded-card border border-warn/40 bg-warn/10 p-3 text-[13px]">
      <p className="font-bold text-warn">Saque bloqueado: bônus ativo</p>
      <p className="text-[12px] leading-relaxed text-soft">
        Faltam <b className="text-text">{formatMoney(left)}</b> em operações na conta real para concluir o volume de negociação. O
        cancelamento do bônus pode ser solicitado a qualquer momento, porém é irreversível.
      </p>
      {onOpenDetails && (
        <button type="button" onClick={onOpenDetails} className="self-start text-[12px] font-semibold text-warn underline">
          Ver detalhes do bônus
        </button>
      )}
    </div>
  );
}
