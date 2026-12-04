import { useEffect, useState, type FormEvent } from 'react';
import type { AdminCouponInput, AdminCouponView } from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import { formatDateTime, formatMoney, parseMoneyToCents } from '../lib/format';
import { Dialog } from './Dialog';
import { Button, Card, cx, EmptyState, ErrorState, Field, FormMessage, LoadingState } from './ui';

type State = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; coupons: AdminCouponView[] };

const errMsg = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const toText = (c: number) => (c / 100).toFixed(c % 100 === 0 ? 0 : 2).replace('.', ',');

interface Form {
  code: string;
  pct: string;
  minDeposit: string;
  maxBonus: string;
  rollover: string;
  validUntil: string;
  maxUses: string;
  firstDepositOnly: boolean;
  active: boolean;
  featured: boolean;
  sort: string;
}

const EMPTY: Form = {
  code: '',
  pct: '100',
  minDeposit: '10',
  maxBonus: '200',
  rollover: '120',
  validUntil: '',
  maxUses: '',
  firstDepositOnly: false,
  active: true,
  featured: false,
  sort: '0',
};

const fromCoupon = (c: AdminCouponView): Form => ({
  code: c.code,
  pct: String(c.pct),
  minDeposit: toText(c.minDepositCents),
  maxBonus: toText(c.maxBonusCents),
  rollover: String(c.rolloverMultiplier),
  // datetime-local wants local time without the zone.
  validUntil: c.validUntil ? new Date(new Date(c.validUntil).getTime() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '',
  maxUses: c.maxUses === null ? '' : String(c.maxUses),
  firstDepositOnly: c.firstDepositOnly,
  active: c.active,
  featured: c.featured,
  sort: String(c.sort),
});

function toInput(f: Form): AdminCouponInput | string {
  const int = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  const pct = int(f.pct);
  const rollover = int(f.rollover);
  const min = parseMoneyToCents(f.minDeposit || '0');
  const max = parseMoneyToCents(f.maxBonus);
  if (!/^[A-Za-z0-9]{3,32}$/.test(f.code.trim())) return 'Código: de 3 a 32 letras ou números, sem espaços.';
  if (!(pct >= 1 && pct <= 1000)) return 'Bônus: de 1% a 1000%.';
  if (min === null) return 'Depósito mínimo inválido.';
  if (max === null || max <= 0) return 'Informe o bônus máximo.';
  if (!(rollover >= 1 && rollover <= 1000)) return 'Volume para sacar: de 1x a 1000x.';
  const uses = f.maxUses.trim() ? int(f.maxUses) : null;
  if (uses !== null && !(uses >= 1)) return 'Limite de usos inválido.';
  return {
    code: f.code.trim().toUpperCase(),
    pct,
    minDepositCents: min,
    maxBonusCents: max,
    rolloverMultiplier: rollover,
    validUntil: f.validUntil ? new Date(f.validUntil).toISOString() : null,
    maxUses: uses,
    firstDepositOnly: f.firstDepositOnly,
    active: f.active,
    featured: f.featured,
    sort: Number.isFinite(int(f.sort)) ? int(f.sort) : 0,
  };
}

function CouponDialog({
  editing,
  onClose,
  onSaved,
}: {
  editing: AdminCouponView | 'new' | null;
  onClose(): void;
  onSaved(c: AdminCouponView, created: boolean): void;
}) {
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!editing) return;
    setForm(editing === 'new' ? EMPTY : fromCoupon(editing));
    setError(null);
  }, [editing]);

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const flag = (k: 'firstDepositOnly' | 'active' | 'featured', label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.checked }))} />
      {label}
    </label>
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input = toInput(form);
    if (typeof input === 'string') return setError(input);
    setBusy(true);
    setError(null);
    try {
      const saved = editing === 'new' ? await api.admin.createCoupon(input) : await api.admin.updateCoupon((editing as AdminCouponView).id, input);
      onSaved(saved, editing === 'new');
    } catch (err) {
      setError(errMsg(err, 'Não foi possível salvar o cupom.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={editing !== null} title={editing === 'new' ? 'Novo cupom' : 'Editar cupom'} onClose={onClose} closeButton>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3" noValidate>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Código" value={form.code} onChange={set('code')} className="col-span-2" hint="Ex.: BONUS500" />
          <Field label="Bônus (%)" inputMode="numeric" value={form.pct} onChange={set('pct')} />
          <Field label="Volume para sacar (x o bônus)" inputMode="numeric" value={form.rollover} onChange={set('rollover')} />
          <Field label="Depósito mínimo (US$)" inputMode="decimal" value={form.minDeposit} onChange={set('minDeposit')} />
          <Field label="Bônus máximo (US$)" inputMode="decimal" value={form.maxBonus} onChange={set('maxBonus')} />
          <Field label="Válido até" type="datetime-local" value={form.validUntil} onChange={set('validUntil')} hint="Vazio: sem prazo." />
          <Field label="Limite de usos" inputMode="numeric" value={form.maxUses} onChange={set('maxUses')} hint="Vazio: sem limite." />
          <Field label="Ordem no popup" inputMode="numeric" value={form.sort} onChange={set('sort')} />
        </div>
        <div className="flex flex-col gap-2">
          {flag('active', 'Ativo (aparece para os clientes)')}
          {flag('featured', 'Destaque "MAIS POPULAR" no popup')}
          {flag('firstDepositOnly', 'Só no primeiro depósito')}
        </div>
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" busy={busy}>
            Salvar
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Deposit bonus coupons: the popup shows the active ones; clients can also type a code. */
export function CouponsTab({ onNotice }: { onNotice(m: string): void }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<AdminCouponView | 'new' | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.admin.coupons().then(
      (coupons) => !cancelled && setState({ status: 'ready', coupons }),
      (err: unknown) => !cancelled && setState({ status: 'error', message: errMsg(err, 'Erro ao carregar os cupons.') }),
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const saved = (c: AdminCouponView, created: boolean) => {
    setEditing(null);
    setAttempt((a) => a + 1);
    onNotice(created ? `Cupom ${c.code} criado.` : `Cupom ${c.code} salvo.`);
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="text-sm text-muted">
            Os cupons ativos aparecem no popup de bônus ao entrar e podem ser digitados no depósito. O bônus vai para a carteira bônus
            quando o Pix é pago.
          </p>
          <Button onClick={() => setEditing('new')}>Novo cupom</Button>
        </div>
      </Card>
      {state.status === 'loading' && (
        <Card>
          <LoadingState label="Carregando cupons…" />
        </Card>
      )}
      {state.status === 'error' && (
        <Card>
          <ErrorState message={state.message} onRetry={() => setAttempt((a) => a + 1)} />
        </Card>
      )}
      {state.status === 'ready' && state.coupons.length === 0 && (
        <Card>
          <EmptyState title="Nenhum cupom" hint="Crie o primeiro cupom de bônus." />
        </Card>
      )}
      {state.status === 'ready' && state.coupons.length > 0 && (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  {['Código', 'Bônus', 'Depósito mín.', 'Bônus máx.', 'Volume', 'Validade', 'Usos', 'Status', ''].map((h) => (
                    <th key={h} className="px-4 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {state.coupons.map((c) => (
                  <tr key={c.id} className={cx(!c.active && 'opacity-60')}>
                    <td className="px-4 py-2 font-bold">
                      {c.code}
                      {c.featured && <span className="ml-1.5 text-xs text-warn">🔥</span>}
                    </td>
                    <td className="px-4 py-2 font-bold text-warn">+{c.pct}%</td>
                    <td className="tabular px-4 py-2">{formatMoney(c.minDepositCents)}</td>
                    <td className="tabular px-4 py-2">{formatMoney(c.maxBonusCents)}</td>
                    <td className="px-4 py-2">{c.rolloverMultiplier}x</td>
                    <td className="px-4 py-2">{c.validUntil ? formatDateTime(c.validUntil) : 'Sem prazo'}</td>
                    <td className="tabular px-4 py-2">
                      {c.uses}
                      {c.maxUses !== null ? ` / ${c.maxUses}` : ''}
                    </td>
                    <td className="px-4 py-2">{c.active ? <span className="text-up">Ativo</span> : 'Inativo'}</td>
                    <td className="px-4 py-2 text-right">
                      <Button variant="secondary" onClick={() => setEditing(c)}>
                        Editar
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <CouponDialog editing={editing} onClose={() => setEditing(null)} onSaved={saved} />
    </div>
  );
}
