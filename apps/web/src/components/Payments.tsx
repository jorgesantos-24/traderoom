import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import QRCode from 'qrcode';
import {
  couponBonusCents,
  PIX_KEY_TYPES,
  withdrawalFeeCents,
  type DepositView,
  type PaymentMethod,
  type PaymentsInfo,
  type PixKeyType,
  type WithdrawalSpeed,
  type WithdrawalView,
} from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import {
  brlToUsdCents,
  depositBrlCents,
  DEPOSIT_STATUS_LABEL,
  formatBrl,
  formatDateTime,
  formatFxRate,
  formatMoney,
  formatSignedMoney,
  parseMoneyToCents,
  PIX_KEY_LABEL,
  usdToBrlCents,
  WITHDRAWAL_STATUS_LABEL,
} from '../lib/format';
import { navigate } from '../lib/router';
import { useHideBalances } from '../lib/hide-balance';
import { useSessionData } from '../lib/session-data';
import { Dialog } from './Dialog';
import { BonusWithdrawNotice, useBonusState, WelcomeBonusOffer } from './BonusCard';
import { CouponBox, useCoupons } from './Coupons';
import { useRealBalance } from './VipLevels';
import { Button, cx, Field, FormMessage, LoadingState } from './ui';

const errMsg = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/** Shown instead of the withdrawal form until the account is verified. Deposits need no verification. */
function KycGate({ info, onClose }: { info: PaymentsInfo; onClose(): void }) {
  const pending = info.kycStatus === 'pending';
  return (
    <div className="flex flex-col gap-4" data-testid="kyc-gate">
      <FormMessage tone="info">
        {pending
          ? 'Seus documentos estão em análise. Os saques serão liberados assim que a verificação for aprovada.'
          : info.kycStatus === 'rejected'
            ? 'Sua verificação foi recusada. Veja o motivo e envie novamente para liberar os saques.'
            : 'Para sacar da conta real, primeiro verifique sua identidade. Leva poucos minutos.'}
      </FormMessage>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Fechar
        </Button>
        {!pending && (
          <Button
            onClick={() => {
              onClose();
              navigate('/verification');
            }}
          >
            Verificar conta
          </Button>
        )}
      </div>
    </div>
  );
}
/** Quick amounts, in dollars (USD cents): the client types what reaches the balance. */
const DEPOSIT_PRESETS = [2_000, 5_000, 10_000, 20_000, 50_000, 100_000];
const POLL_MS = 4000;

/** Loads limits and the CPF on file each time a dialog opens. */
function usePaymentsInfo(open: boolean) {
  const [info, setInfo] = useState<PaymentsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setInfo(null);
    setError(null);
    api.payments().then(
      (r) => !cancelled && setInfo(r.info),
      (err: unknown) => !cancelled && setError(errMsg(err, 'Não foi possível carregar.')),
    );
    return () => {
      cancelled = true;
    };
  }, [open]);
  return { info, error };
}

/** Live conversion preview between the amount typed and the other currency. */
function ConversionBox({ rate, label, value }: { rate: number | null; label: string; value: string }) {
  if (!rate) {
    return <FormMessage tone="error">Cotação do dólar indisponível no momento. Tente novamente em instantes.</FormMessage>;
  }
  return (
    <div className="rounded-control border border-border bg-field px-3 py-2" data-testid="fx-preview">
      <div className="text-xs text-muted">{label}</div>
      <div className="tabular text-lg font-bold text-up">{value}</div>
      <div className="text-xs text-muted">Cotação: {formatFxRate(rate)}</div>
    </div>
  );
}

const centsToText = (c: number) => (c / 100).toFixed(c % 100 === 0 ? 0 : 2).replace('.', ',');

/** Pix deposit: amount (+ CPF the first time) → QR code and copia e cola → confirmation. */
export function DepositDialog({ open, onClose, coupon = null }: { open: boolean; onClose(): void; coupon?: string | null }) {
  const { refreshWallet, setAccount } = useSessionData();
  const { info, error: infoError } = usePaymentsInfo(open);
  const [amount, setAmount] = useState(centsToText(DEPOSIT_PRESETS[1] as number));
  const [cpf, setCpf] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deposit, setDeposit] = useState<DepositView | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { state: bonus } = useBonusState(open);
  const coupons = useCoupons(open);
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [method, setMethod] = useState<PaymentMethod>('pix');
  const [copiedAmount, setCopiedAmount] = useState(false);

  // Fresh form every time it opens, with the coupon picked in the bonus popup, if any.
  useEffect(() => {
    if (!open) return;
    setDeposit(null);
    setQr(null);
    setError(null);
    setCopied(false);
    setCopiedAmount(false);
    setCouponCode(coupon);
    setMethod('pix');
  }, [open, coupon]);
  // Only crypto is on: start there.
  useEffect(() => {
    if (info && !info.enabled && info.crypto) setMethod('crypto');
  }, [info]);
  const isCrypto = method === 'crypto' && info?.crypto != null;
  const available = info ? info.enabled || info.crypto != null : false;

  // A coupon picked in the popup: start at its minimum deposit (in dollars, like the field).
  const picked = coupon ? coupons?.coupons.find((c) => c.code === coupon) : undefined;
  const rate = info?.depositRate ?? null;
  useEffect(() => {
    if (!open || !picked || !rate) return;
    setAmount(centsToText(Math.max(info?.depositMinUsdCents ?? 0, picked.minDepositCents)));
  }, [open, picked, rate]);

  // The QR carries the Pix code, or the wallet address for crypto.
  const qrText = deposit?.pixCode ?? deposit?.crypto?.address ?? null;
  useEffect(() => {
    if (!qrText) return;
    void QRCode.toDataURL(qrText, { margin: 1, width: 240 }).then(setQr, () => setQr(null));
  }, [qrText]);

  // Wait for the payment; the server checks with the gateway on each poll.
  const waitingId = open && deposit?.status === 'pending' ? deposit.id : null;
  useEffect(() => {
    if (!waitingId) return;
    const t = setInterval(() => {
      api.deposit(waitingId).then(
        (d) => {
          setDeposit(d);
          if (d.status === 'paid') {
            setAccount('real');
            void refreshWallet();
          }
        },
        () => {},
      );
    }, POLL_MS);
    return () => clearInterval(t);
  }, [waitingId, refreshWallet, setAccount]);

  // Dollars typed (what reaches the balance); the Pix is the reais of that at the quote, set by the server.
  const cents = parseMoneyToCents(amount);
  const brl = cents !== null && rate ? depositBrlCents(cents, rate) : null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!info || cents === null) return;
    if (isCrypto && info.crypto) {
      if (cents < info.crypto.depositMinUsdCents) return setError(`O depósito mínimo é ${formatMoney(info.crypto.depositMinUsdCents)}.`);
      if (cents > info.crypto.depositMaxUsdCents) return setError(`O depósito máximo é ${formatMoney(info.crypto.depositMaxUsdCents)}.`);
      setBusy(true);
      setError(null);
      try {
        setDeposit(await api.createDeposit(cents, undefined, couponCode, 'crypto'));
      } catch (err) {
        setError(errMsg(err, 'Não foi possível gerar o endereço de depósito.'));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (cents < info.depositMinUsdCents) {
      setError(`O depósito mínimo é ${formatMoney(info.depositMinUsdCents)}.`);
      return;
    }
    if (rate && brl !== null && brl > info.depositMaxCents) {
      setError(`O depósito máximo é ${formatMoney(brlToUsdCents(info.depositMaxCents, rate))}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setDeposit(await api.createDeposit(cents, info.cpf ? undefined : cpf, couponCode));
    } catch (err) {
      setError(errMsg(err, 'Não foi possível gerar o Pix.'));
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    const text = deposit?.pixCode ?? deposit?.crypto?.address;
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  const copyAmount = () => {
    if (!deposit?.crypto) return;
    void navigator.clipboard?.writeText(deposit.crypto.amount).then(() => {
      setCopiedAmount(true);
      setTimeout(() => setCopiedAmount(false), 2000);
    });
  };

  const balance = useRealBalance();
  const couponBonus =
    couponCode && cents !== null ? (() => {
      const c = coupons?.coupons.find((x) => x.code === couponCode);
      return c && cents >= c.minDepositCents ? couponBonusCents(c, cents) : 0;
    })() : 0;
  const step = deposit ? 2 : 1;

  return (
    <Dialog open={open} title="Depósito" onClose={onClose} xl flush closeButton>
      <div className="grid min-h-0 md:grid-cols-[232px_minmax(0,1fr)]">
        {/* Left: balance and payment methods (only Pix for now). */}
        <aside className="grid grid-cols-2 gap-3 border-b border-white/8 bg-black/25 p-3 md:flex md:flex-col md:gap-4 md:border-r md:border-b-0 md:p-4">
          <div className="flex items-center gap-3 rounded-card border border-white/6 bg-white/[0.03] p-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-full bg-up/15 text-[11px] font-black text-up">US$</span>
            <div className="min-w-0">
              <div className="text-[11px] text-muted">Saldo atual</div>
              <div className="tabular truncate text-[15px] font-bold" data-testid="deposit-balance">
                {balance === null ? '—' : formatMoney(balance)}
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            {(!info || info.enabled) && (
              <>
                <div className="hidden text-[11px] font-semibold tracking-wide text-muted uppercase md:block">Pagamento local</div>
                <MethodButton active={!isCrypto} disabled={!!deposit} onClick={() => setMethod('pix')} mark={<PixMark />} title="Pix">
                  Instantâneo<span className="hidden md:inline"> · 24h por dia</span>
                </MethodButton>
              </>
            )}
            {info?.crypto && (
              <>
                <div className="mt-1 hidden text-[11px] font-semibold tracking-wide text-muted uppercase md:block">Cripto</div>
                <MethodButton
                  active={isCrypto}
                  disabled={!!deposit}
                  onClick={() => setMethod('crypto')}
                  mark={<UsdtMark />}
                  title={info.crypto.symbol}
                  testId="method-crypto"
                >
                  Rede {info.crypto.network}
                </MethodButton>
              </>
            )}
          </div>
          <ul className="mt-auto hidden flex-col gap-2 text-[12px] text-muted md:flex">
            <li className="flex gap-2">
              <Check /> Crédito em dólares na conta real
            </li>
            {isCrypto ? (
              <>
                <li className="flex gap-2">
                  <Check /> 1 USDT = US$ 1, sem conversão
                </li>
                <li className="flex gap-2">
                  <Check /> Crédito após a confirmação na rede
                </li>
              </>
            ) : (
              <>
                <li className="flex gap-2">
                  <Check /> Cotação travada ao gerar o Pix
                </li>
                <li className="flex gap-2">
                  <Check /> Pague de uma conta no seu CPF
                </li>
              </>
            )}
          </ul>
        </aside>

        {/* Right: the step in progress. */}
        <section className="flex min-w-0 flex-col gap-4 p-4 md:p-5">
          {infoError && <FormMessage tone="error">{infoError}</FormMessage>}
          {!info && !infoError && <LoadingState label="Carregando…" />}
          {info && !available && (
            <>
              <FormMessage tone="info">Depósitos ainda não estão disponíveis. Tente novamente mais tarde.</FormMessage>
              <div className="flex justify-end">
                <Button variant="ghost" onClick={onClose}>
                  Fechar
                </Button>
              </div>
            </>
          )}

          {available && (
            <div className="flex items-center gap-2.5">
              <span className="grid size-6 place-items-center rounded-full bg-up text-[12px] font-bold text-white">{step}</span>
              <div className="leading-tight">
                <div className="text-[11px] text-muted">Passo {step} de 2</div>
                <div className="text-[14px] font-semibold">
                  {isCrypto ? (step === 1 ? 'USDT · TRC20' : 'Envie o USDT') : step === 1 ? 'Pix · Brasil' : 'Pague o Pix'}
                </div>
              </div>
            </div>
          )}

          {info && available && !deposit && (
            <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
              <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
                <Field
                  label="Valor (US$)"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  trailing={<span className="pr-2.5 text-[11px] font-semibold text-muted">USD</span>}
                />
                <span aria-hidden="true" className="mx-auto mb-2 hidden size-8 place-items-center rounded-full bg-up/15 text-up sm:grid">
                  <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M7 7h11l-3-3M17 17H6l3 3" />
                  </svg>
                </span>
                <div className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-text">{isCrypto ? 'Você envia (aprox.)' : 'Você paga (R$)'}</span>
                  <div
                    className="flex items-center justify-between rounded-control border border-border bg-field/60 px-3 py-2.5 text-base sm:text-sm"
                    data-testid="fx-preview"
                  >
                    <span className="tabular font-semibold">
                      {isCrypto ? (cents !== null ? (cents / 100).toFixed(2) : '—') : brl !== null ? formatBrl(brl) : '—'}
                    </span>
                    <span className="text-[11px] font-semibold text-muted">{isCrypto ? 'USDT' : 'BRL'}</span>
                  </div>
                </div>
              </div>
              {isCrypto && info.crypto ? (
                <p className="-mt-2 text-xs text-muted">
                  Mínimo {formatMoney(info.crypto.depositMinUsdCents)} · O valor exato em USDT aparece no próximo passo.
                </p>
              ) : info.depositRate ? (
                <p className="-mt-2 text-xs text-muted">
                  Mínimo {formatMoney(info.depositMinUsdCents)} · Cotação: {formatFxRate(info.depositRate)}
                </p>
              ) : (
                <FormMessage tone="error">Cotação do dólar indisponível no momento. Tente novamente em instantes.</FormMessage>
              )}

              <div>
                <div className="mb-2 text-sm font-medium">Sugestões</div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {DEPOSIT_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setAmount(centsToText(p))}
                      className={cx(
                        'flex items-baseline gap-1.5 rounded-control border px-3 py-2.5 text-left transition-colors',
                        cents === p ? 'border-up bg-up/10' : 'border-border bg-field/60 hover:border-muted/60',
                      )}
                    >
                      <span className="text-[11px] text-muted">US$</span>
                      <span className="tabular text-[15px] font-bold">{(p / 100).toLocaleString('pt-BR')}</span>
                    </button>
                  ))}
                </div>
              </div>

              <WelcomeBonusOffer state={bonus} />
              <CouponBox data={coupons} code={couponCode} onChange={setCouponCode} depositUsdCents={cents} />
              {isCrypto ? null : info.cpf ? (
                <p className="text-xs text-muted">CPF do pagador: {info.cpf}</p>
              ) : (
                <Field
                  label="CPF do titular"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="000.000.000-00"
                  value={cpf}
                  onChange={(e) => setCpf(e.target.value)}
                  hint="Pedido só no primeiro depósito. O Pix deve sair de uma conta em seu nome."
                />
              )}

              <div className="rounded-card border border-white/8 bg-black/20 p-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm text-muted">Total na conta real</span>
                  <span className="tabular text-lg font-bold text-up">{cents !== null ? formatMoney(cents) : '—'}</span>
                </div>
                {couponBonus > 0 && (
                  <div className="mt-1 flex items-center justify-between gap-3 text-[13px]">
                    <span className="text-muted">Bônus do cupom</span>
                    <span className="tabular font-semibold text-warn">+ {formatMoney(couponBonus)}</span>
                  </div>
                )}
              </div>

              {error && <FormMessage tone="error">{error}</FormMessage>}
              <Button
                type="submit"
                variant="up"
                busy={busy}
                disabled={cents === null || (!isCrypto && !info.depositRate)}
                className="w-full py-3 text-[15px]"
              >
                {isCrypto ? 'Gerar endereço de depósito' : 'Gerar Pix'}
              </Button>
            </form>
          )}

          {deposit && deposit.status === 'pending' && deposit.crypto && (
            <div className="flex flex-col items-center gap-3 text-center" data-testid="deposit-crypto">
              <p className="text-sm">
                Envie exatamente{' '}
                <strong className="tabular">
                  {deposit.crypto.amount} {deposit.crypto.symbol}
                </strong>{' '}
                na rede <strong>{deposit.crypto.network}</strong>:
              </p>
              <p className="-mt-2 text-xs text-muted">
                Você recebe <strong className="tabular text-up">{formatMoney(deposit.usdCents)}</strong> na conta real
              </p>
              {qr ? (
                <img src={qr} alt="QR Code do endereço" className="size-56 rounded-control bg-white p-2" />
              ) : (
                <div className="size-56 animate-pulse rounded-control bg-field" />
              )}
              <div className="w-full max-w-md">
                <div className="mb-1 text-left text-xs text-muted">Endereço {deposit.crypto.symbol} ({deposit.crypto.network})</div>
                <div className="flex gap-2">
                  <input
                    readOnly
                    value={deposit.crypto.address}
                    onFocus={(e) => e.target.select()}
                    className="min-w-0 flex-1 truncate rounded-control border border-border bg-field px-3 py-2 text-xs"
                    aria-label="Endereço de depósito"
                  />
                  <Button variant="secondary" onClick={copy}>
                    {copied ? 'Copiado!' : 'Copiar'}
                  </Button>
                </div>
                <div className="mt-2 mb-1 text-left text-xs text-muted">Valor</div>
                <div className="flex gap-2">
                  <input
                    readOnly
                    value={deposit.crypto.amount}
                    onFocus={(e) => e.target.select()}
                    className="min-w-0 flex-1 rounded-control border border-border bg-field px-3 py-2 text-xs"
                    aria-label="Valor em USDT"
                  />
                  <Button variant="secondary" onClick={copyAmount}>
                    {copiedAmount ? 'Copiado!' : 'Copiar'}
                  </Button>
                </div>
              </div>
              <FormMessage tone="info">
                Envie somente {deposit.crypto.symbol} pela rede {deposit.crypto.network}. Outra moeda ou rede pode fazer o valor se perder.
                Se enviar menos que o valor, o crédito fica em análise.
              </FormMessage>
              <p className="flex items-center gap-2 text-xs text-muted" role="status">
                <span className="size-2 animate-pulse rounded-full bg-warn" /> Aguardando a transferência… o crédito entra após a confirmação
                na rede.
              </p>
            </div>
          )}

          {deposit && deposit.status === 'pending' && !deposit.crypto && (
            <div className="flex flex-col items-center gap-3 text-center" data-testid="deposit-pix">
              <p className="text-sm">
                Pague <strong className="tabular">{formatBrl(deposit.amountCents)}</strong> pelo app do seu banco:
              </p>
              <p className="-mt-2 text-xs text-muted" data-testid="deposit-usd">
                Você recebe <strong className="tabular text-up">{formatMoney(deposit.usdCents)}</strong> ({formatFxRate(deposit.fxRate)})
              </p>
              {qr ? (
                <img src={qr} alt="QR Code do Pix" className="size-56 rounded-control bg-white p-2" />
              ) : (
                <div className="size-56 animate-pulse rounded-control bg-field" />
              )}
              <div className="w-full max-w-md">
                <div className="mb-1 text-left text-xs text-muted">Pix copia e cola</div>
                <div className="flex gap-2">
                  <input
                    readOnly
                    value={deposit.pixCode ?? ''}
                    onFocus={(e) => e.target.select()}
                    className="min-w-0 flex-1 truncate rounded-control border border-border bg-field px-3 py-2 text-xs"
                    aria-label="Código Pix copia e cola"
                  />
                  <Button variant="secondary" onClick={copy}>
                    {copied ? 'Copiado!' : 'Copiar'}
                  </Button>
                </div>
              </div>
              <p className="flex items-center gap-2 text-xs text-muted" role="status">
                <span className="size-2 animate-pulse rounded-full bg-warn" /> Aguardando o pagamento… esta janela atualiza sozinha.
              </p>
            </div>
          )}

          {deposit && deposit.status === 'paid' && (
            <>
              <FormMessage tone="success">
                {deposit.method === 'crypto'
                  ? `Depósito em USDT confirmado! ${formatMoney(deposit.usdCents)} já estão na sua conta real.`
                  : `Depósito de ${formatBrl(deposit.amountCents)} confirmado! ${formatMoney(deposit.usdCents)} já estão na sua conta real.`}
              </FormMessage>
              <div className="flex justify-end">
                <Button onClick={onClose}>Começar a negociar</Button>
              </div>
            </>
          )}

          {deposit && (deposit.status === 'expired' || deposit.status === 'failed') && (
            <>
              <FormMessage tone="error">
                {deposit.method === 'crypto' ? 'Este depósito' : 'Este Pix'} {deposit.status === 'expired' ? 'expirou' : 'não foi concluído'}. Gere
                um novo para depositar.
              </FormMessage>
              <div className="flex justify-end">
                <Button onClick={() => setDeposit(null)}>Gerar outro</Button>
              </div>
            </>
          )}
        </section>
      </div>
    </Dialog>
  );
}

/** A plain diamond for the Pix method (not the official logo). */
function PixMark() {
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-control bg-[#32bcad]/15">
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 text-[#32bcad]" fill="currentColor">
        <path d="M12 2.5 21.5 12 12 21.5 2.5 12z" opacity=".35" />
        <path d="M12 7.2 16.8 12 12 16.8 7.2 12z" />
      </svg>
    </span>
  );
}

/** A plain round mark for USDT (not the official logo). */
function UsdtMark() {
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-control bg-[#26a17b]/15 text-[13px] font-black text-[#26a17b]">₮</span>
  );
}

function MethodButton({
  active,
  disabled,
  onClick,
  mark,
  title,
  testId,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  onClick(): void;
  mark: ReactNode;
  title: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled && !active}
      onClick={onClick}
      data-testid={testId}
      className={cx(
        'flex w-full items-center gap-3 rounded-card border p-3 text-left transition-colors disabled:opacity-50',
        active ? 'border-up/60 bg-up/10 shadow-[0_0_22px_-10px_var(--color-up)]' : 'border-white/8 bg-white/[0.02] hover:border-white/20',
      )}
    >
      {mark}
      <span className="min-w-0">
        <b className="block text-[14px]">{title}</b>
        <span className="text-[11px] text-muted">{children}</span>
      </span>
    </button>
  );
}

function Check() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="mt-0.5 size-3.5 shrink-0 text-up" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

const KEY_PLACEHOLDER: Record<PixKeyType, string> = {
  CPF: '000.000.000-00',
  CNPJ: '00.000.000/0000-00',
  EMAIL: 'voce@email.com',
  PHONE: '(11) 99999-9999',
  RANDOM: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
};

const pctText = (p: number) => p.toLocaleString('pt-BR', { maximumFractionDigits: 2 });

/**
 * Pix withdrawal request from the real account. Standard: lower fee, an admin reviews it (up to 3 business days).
 * Automatic: higher fee, sent at once.
 */
export function WithdrawDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const { accounts, refreshWallet } = useSessionData();
  const { info, error: infoError } = usePaymentsInfo(open);
  const [amount, setAmount] = useState('');
  const [keyType, setKeyType] = useState<PixKeyType>('CPF');
  const [key, setKey] = useState('');
  const [speed, setSpeed] = useState<WithdrawalSpeed>('standard');
  const [method, setMethod] = useState<PaymentMethod>('pix');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ usd: number; fee: number; brl: number; speed: WithdrawalSpeed; sent: boolean; crypto: boolean } | null>(
    null,
  );
  const { state: bonus } = useBonusState(open);

  useEffect(() => {
    if (!open) return;
    setDone(null);
    setError(null);
    setAmount('');
    setKey('');
    setAddress('');
    setSpeed('standard');
    setMethod('pix');
  }, [open]);
  const cryptoOn = info?.crypto?.withdrawals === true;
  useEffect(() => {
    if (info && !info.enabled && info.crypto?.withdrawals) setMethod('crypto');
  }, [info]);
  const isCrypto = method === 'crypto' && cryptoOn;
  const available = info ? info.enabled || cryptoOn : false;

  const hide = useHideBalances();
  const realBalance = accounts.status === 'ready' ? (accounts.data.find((a) => a.account === 'real')?.balanceCents ?? 0) : null;
  const cents = parseMoneyToCents(amount);
  // Same rule as the server: the fee comes out of the amount asked, the Pix carries the rest.
  const instantPct = info?.instantWithdrawFeePct ?? null;
  const chosen: WithdrawalSpeed = speed === 'instant' && instantPct !== null ? 'instant' : 'standard';
  const feePct = info ? (isCrypto ? (info.crypto?.withdrawFeePct ?? 0) : chosen === 'instant' ? (instantPct ?? 0) : info.withdrawFeePct) : 0;
  const fee = cents !== null && info ? withdrawalFeeCents(cents, feePct) : null;
  const net = cents !== null && fee !== null ? cents - fee : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!info || cents === null) return;
    if (cents < info.withdrawMinCents) return setError(`O saque mínimo é ${formatMoney(info.withdrawMinCents)}.`);
    if (cents > info.withdrawMaxCents) return setError(`O saque máximo é ${formatMoney(info.withdrawMaxCents)} por vez.`);
    if (realBalance !== null && cents > realBalance) return setError('Valor maior que o saldo da conta real.');
    setBusy(true);
    setError(null);
    try {
      const w = await api.createWithdrawal(
        isCrypto
          ? { amountCents: cents, method: 'crypto', cryptoAddress: address.trim() }
          : { amountCents: cents, pixKeyType: keyType, pixKey: key, speed: chosen },
      );
      setDone({
        usd: w.amountCents,
        fee: w.feeCents,
        brl: w.pixAmountCents,
        speed: w.speed,
        sent: w.status !== 'requested' && w.status !== 'approved',
        crypto: w.method === 'crypto',
      });
      void refreshWallet();
    } catch (err) {
      setError(errMsg(err, 'Não foi possível pedir o saque.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} title={cryptoOn ? 'Sacar' : 'Sacar via Pix'} onClose={onClose}>
      {infoError && <FormMessage tone="error">{infoError}</FormMessage>}
      {!info && !infoError && <LoadingState label="Carregando…" />}
      {info && !available && <FormMessage tone="info">Saques ainda não estão disponíveis. Tente novamente mais tarde.</FormMessage>}

      {info && available && info.kycStatus !== 'approved' && <KycGate info={info} onClose={onClose} />}
      {info && available && info.kycStatus === 'approved' && done === null && (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
          <BonusWithdrawNotice state={bonus} />
          {cryptoOn && info.enabled && (
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Forma de saque">
              {(
                [
                  ['pix', 'Pix', 'Em reais, na sua conta'],
                  ['crypto', `${info.crypto!.symbol} (${info.crypto!.network})`, 'Na sua carteira cripto'],
                ] as const
              ).map(([value, title, line]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={method === value}
                  data-testid={`withdraw-method-${value}`}
                  onClick={() => setMethod(value)}
                  className={cx(
                    'rounded-control border px-3 py-2 text-left',
                    method === value ? 'border-brand bg-brand/10' : 'border-border hover:border-muted',
                  )}
                >
                  <div className={cx('text-sm font-semibold', method === value && 'text-brand')}>{title}</div>
                  <div className="text-xs text-muted">{line}</div>
                </button>
              ))}
            </div>
          )}
          <div className="rounded-control border border-border bg-field px-3 py-2">
            <div className="text-xs text-muted">Disponível na conta real</div>
            <div className="tabular text-lg font-bold text-up">{realBalance === null ? '—' : hide.money(realBalance)}</div>
          </div>
          <div className="flex items-end gap-2">
            <Field
              label="Valor (US$)"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="flex-1"
              hint={`Mínimo ${formatMoney(info.withdrawMinCents)}. Máximo ${formatMoney(info.withdrawMaxCents)} por vez.`}
            />
            {realBalance !== null && realBalance > 0 && (
              <Button variant="secondary" className="mb-6" onClick={() => setAmount(centsToText(Math.min(realBalance, info.withdrawMaxCents)))}>
                Tudo
              </Button>
            )}
          </div>
          {instantPct !== null && !isCrypto && (
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">Tipo de saque</span>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Tipo de saque">
                {(
                  [
                    ['standard', 'Normal', `Taxa ${pctText(info.withdrawFeePct)}%`, 'Até 3 dias úteis'],
                    ['instant', 'Automático', `Taxa ${pctText(instantPct)}%`, 'Enviado na hora'],
                  ] as const
                ).map(([value, title, feeLine, timeLine]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={chosen === value}
                    data-testid={`speed-${value}`}
                    onClick={() => setSpeed(value)}
                    className={cx(
                      'rounded-control border px-3 py-2 text-left',
                      chosen === value ? 'border-brand bg-brand/10' : 'border-border hover:border-muted',
                    )}
                  >
                    <div className={cx('text-sm font-semibold', chosen === value && 'text-brand')}>{title}</div>
                    <div className="text-xs text-muted">{feeLine}</div>
                    <div className="text-xs text-muted">{timeLine}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          {feePct > 0 && (
            <div className="flex flex-col gap-0.5 text-sm" data-testid="withdraw-fee">
              <div className="flex justify-between">
                <span className="text-muted">Taxa de saque ({pctText(feePct)}%)</span>
                <span className="tabular">{fee === null ? '—' : `− ${formatMoney(fee)}`}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted">Valor enviado</span>
                <span className="tabular font-medium">{net === null ? '—' : formatMoney(net)}</span>
              </div>
            </div>
          )}
          {isCrypto ? (
            <>
              <div className="rounded-control border border-border bg-field px-3 py-2" data-testid="crypto-preview">
                <div className="text-xs text-muted">Você recebe na carteira</div>
                <div className="tabular text-lg font-bold text-up">{net !== null ? `${(net / 100).toFixed(2)} USDT` : '—'}</div>
                <div className="text-xs text-muted">1 USDT = US$ 1 · a rede pode descontar uma pequena taxa</div>
              </div>
              <Field
                label={`Endereço ${info.crypto!.symbol} (${info.crypto!.network})`}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="T..."
                autoComplete="off"
                hint="Confira com cuidado: envio para endereço errado não pode ser desfeito."
              />
              <p className="text-xs text-muted">
                O valor sai do saldo agora e o saque passa por análise antes de ser enviado. Use somente um endereço da rede{' '}
                {info.crypto!.network}.
              </p>
            </>
          ) : (
            <>
          <ConversionBox
            rate={info.withdrawRate}
            label="Você recebe via Pix"
            value={net !== null && info.withdrawRate ? formatBrl(usdToBrlCents(net, info.withdrawRate)) : '—'}
          />
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Tipo de chave Pix</span>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Tipo de chave Pix">
              {PIX_KEY_TYPES.map((t) => (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={keyType === t}
                  onClick={() => setKeyType(t)}
                  className={cx(
                    'rounded-control border px-2.5 py-1 text-xs font-medium',
                    keyType === t ? 'border-brand bg-brand/10 text-brand' : 'border-border text-muted hover:text-text',
                  )}
                >
                  {PIX_KEY_LABEL[t]}
                </button>
              ))}
            </div>
          </div>
          <Field
            label="Chave Pix"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={KEY_PLACEHOLDER[keyType]}
            autoComplete="off"
          />
          <p className="text-xs text-muted">
            {chosen === 'instant'
              ? 'O valor sai do saldo agora e o Pix é enviado na hora, sem análise. Use uma chave em seu nome.'
              : 'O valor sai do saldo agora e o saque passa por análise; você recebe em até 3 dias úteis. Use uma chave em seu nome.'}
          </p>
            </>
          )}
          {error && <FormMessage tone="error">{error}</FormMessage>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button
              type="submit"
              busy={busy}
              disabled={cents === null || (isCrypto ? address.trim() === '' : key.trim() === '' || !info.withdrawRate)}
            >
              Pedir saque
            </Button>
          </div>
        </form>
      )}

      {done !== null && (
        <>
          <FormMessage tone="success">
            Pedido de saque de {formatMoney(done.usd)}
            {done.fee > 0 ? ` (taxa de ${formatMoney(done.fee)})` : ''}:{' '}
            {done.crypto ? `você recebe ${(done.brl / 100).toFixed(2)} USDT na sua carteira.` : `você recebe ${formatBrl(done.brl)} via Pix.`}{' '}
            {done.crypto
              ? 'Ele está em análise e você acompanha o andamento na Carteira.'
              : done.speed === 'instant' && done.sent
              ? 'O Pix já foi enviado; você acompanha o andamento na Carteira.'
              : done.speed === 'instant'
                ? 'Estamos concluindo o envio; você acompanha o andamento na Carteira.'
                : 'Ele está em análise (até 3 dias úteis) e você acompanha o andamento na Carteira.'}
          </FormMessage>
          <div className="flex justify-end">
            <Button onClick={onClose}>Fechar</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

const STATUS_TONE: Record<string, string> = {
  paid: 'text-up',
  completed: 'text-up',
  pending: 'text-warn',
  requested: 'text-warn',
  approved: 'text-warn',
  processing: 'text-warn',
};

/** Recent Pix deposits and withdrawals with their status, for the wallet page. */
export function PaymentsHistory() {
  const { accounts, refreshWallet } = useSessionData();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.payments>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'deposit' | 'withdraw' | null>(null);
  const [canceling, setCanceling] = useState<WithdrawalView | null>(null);
  // Reload whenever balances change (a deposit confirmed, a withdrawal requested…).
  useEffect(() => {
    let cancelled = false;
    api.payments().then(
      (r) => !cancelled && setData(r),
      (err: unknown) => !cancelled && setError(errMsg(err, 'Não foi possível carregar.')),
    );
    return () => {
      cancelled = true;
    };
  }, [accounts]);

  const rows = data
    ? [
        ...data.deposits.map((d) => ({
          id: d.id,
          at: d.createdAt,
          kind: d.method === 'crypto' ? 'Depósito USDT' : 'Depósito Pix',
          cents: d.usdCents,
          brl: d.amountCents,
          crypto: d.method === 'crypto',
          status: d.status,
          label: DEPOSIT_STATUS_LABEL[d.status],
          note: null as string | null,
          withdrawal: null as WithdrawalView | null,
        })),
        ...data.withdrawals.map((w) => ({
          id: w.id,
          at: w.createdAt,
          kind:
            w.method === 'crypto'
              ? `Saque ${w.cryptoAsset ?? 'cripto'}`
              : `Saque Pix${w.speed === 'instant' ? ' automático' : ''}${w.pixKeyType ? ` (${PIX_KEY_LABEL[w.pixKeyType]})` : ''}`,
          cents: -w.amountCents,
          brl: w.pixAmountCents,
          crypto: w.method === 'crypto',
          status: w.status,
          label: WITHDRAWAL_STATUS_LABEL[w.status],
          note: w.note,
          withdrawal: w,
        })),
      ].sort((a, b) => b.at.localeCompare(a.at))
    : [];

  return (
    <section className="mb-4 rounded-card border border-border bg-surface" aria-labelledby="payments-title">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 id="payments-title" className="text-base font-semibold">
          Depósitos e saques
        </h2>
        <div className="flex gap-2">
          <Button variant="up" onClick={() => setDialog('deposit')}>
            Depositar
          </Button>
          <Button variant="secondary" onClick={() => setDialog('withdraw')}>
            Sacar
          </Button>
        </div>
      </div>
      {error && <FormMessage tone="error">{error}</FormMessage>}
      {!data && !error && <LoadingState label="Carregando…" />}
      {data && rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted">Nenhum depósito ou saque ainda.</p>}
      {rows.length > 0 && (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm" data-testid="payment-row">
              <div className="min-w-0">
                <div className="font-medium">{r.kind}</div>
                <div className="text-xs text-muted">
                  {formatDateTime(r.at)} · {r.crypto ? `${(r.brl / 100).toFixed(2)} USDT` : formatBrl(r.brl)}
                  {r.note ? ` — ${r.note}` : ''}
                </div>
              </div>
              <div className="text-right">
                <div className={cx('tabular font-semibold', r.cents > 0 ? 'text-up' : 'text-text')}>{formatSignedMoney(r.cents)}</div>
                <div className={cx('text-xs', STATUS_TONE[r.status] ?? 'text-muted')}>{r.label}</div>
                {r.withdrawal?.cancelable && (
                  <button
                    type="button"
                    className="mt-0.5 text-xs font-medium text-down underline-offset-2 hover:underline"
                    onClick={() => setCanceling(r.withdrawal)}
                  >
                    Cancelar saque
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <DepositDialog open={dialog === 'deposit'} onClose={() => setDialog(null)} />
      <WithdrawDialog open={dialog === 'withdraw'} onClose={() => setDialog(null)} />
      <CancelWithdrawalDialog
        withdrawal={canceling}
        onClose={() => setCanceling(null)}
        onCanceled={() => {
          setCanceling(null);
          // The balance changes, which reloads this list too.
          void refreshWallet();
        }}
      />
    </section>
  );
}

/** Confirms taking back a withdrawal that has not gone to the bank yet; the full amount returns to the real balance. */
function CancelWithdrawalDialog({
  withdrawal,
  onClose,
  onCanceled,
}: {
  withdrawal: WithdrawalView | null;
  onClose(): void;
  onCanceled(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [withdrawal]);

  const confirm = async () => {
    if (!withdrawal) return;
    setBusy(true);
    setError(null);
    try {
      await api.cancelWithdrawal(withdrawal.id);
      onCanceled();
    } catch (err) {
      setError(errMsg(err, 'Não foi possível cancelar o saque.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={withdrawal !== null} title="Cancelar saque" onClose={onClose}>
      {withdrawal && (
        <div className="flex flex-col gap-3 text-sm">
          <p>
            Cancelar o saque de <strong className="tabular">{formatMoney(withdrawal.amountCents)}</strong> (
            {withdrawal.method === 'crypto' ? `${(withdrawal.pixAmountCents / 100).toFixed(2)} USDT` : `${formatBrl(withdrawal.pixAmountCents)} via Pix`})? O valor total, taxa incluída, volta para o saldo da sua conta real.
          </p>
          {error && <FormMessage tone="error">{error}</FormMessage>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose} disabled={busy}>
              Voltar
            </Button>
            <Button variant="down" onClick={() => void confirm()} busy={busy} data-testid="confirm-cancel-withdrawal">
              Cancelar saque
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
