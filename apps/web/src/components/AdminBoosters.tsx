import { useEffect, useState, type FormEvent } from 'react';
import type { AdminBoosterInput, AdminBoosterView, BoosterKind } from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import { formatMoney, parseMoneyToCents } from '../lib/format';
import { Dialog } from './Dialog';
import { Button, Card, cx, EmptyState, ErrorState, Field, FormMessage, LoadingState } from './ui';

type State = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; boosters: AdminBoosterView[] };

const errMsg = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const toText = (c: number) => (c / 100).toFixed(c % 100 === 0 ? 0 : 2).replace('.', ',');

interface Form {
  name: string;
  kind: BoosterKind;
  pct: string;
  price: string;
  duration: string;
  oncePerUser: boolean;
  featured: boolean;
  active: boolean;
  sort: string;
}

const EMPTY: Form = {
  name: '',
  kind: 'add',
  pct: '5',
  price: '5',
  duration: '10',
  oncePerUser: false,
  featured: false,
  active: true,
  sort: '0',
};

const fromBooster = (b: AdminBoosterView): Form => ({
  name: b.name,
  kind: b.kind,
  pct: String(b.pct),
  price: toText(b.priceCents),
  duration: String(b.durationMin),
  oncePerUser: b.oncePerUser,
  featured: b.featured,
  active: b.active,
  sort: String(b.sort),
});

function toInput(f: Form): AdminBoosterInput | string {
  const int = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  const pct = int(f.pct);
  const duration = int(f.duration);
  const price = parseMoneyToCents(f.price || '0');
  if (f.name.trim().length < 2 || f.name.trim().length > 40) return 'Nome: de 2 a 40 letras.';
  if (!(pct >= 1 && pct <= 100)) return 'Porcentagem: de 1% a 100%.';
  if (price === null) return 'Preço inválido.';
  if (!(duration >= 1 && duration <= 1440)) return 'Duração: de 1 a 1440 minutos.';
  return {
    name: f.name.trim(),
    kind: f.kind,
    pct,
    priceCents: price,
    durationMin: duration,
    oncePerUser: f.oncePerUser,
    featured: f.featured,
    active: f.active,
    sort: Number.isFinite(int(f.sort)) ? int(f.sort) : 0,
  };
}

function BoosterDialog({
  editing,
  onClose,
  onSaved,
}: {
  editing: AdminBoosterView | 'new' | null;
  onClose(): void;
  onSaved(b: AdminBoosterView, created: boolean): void;
}) {
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!editing) return;
    setForm(editing === 'new' ? EMPTY : fromBooster(editing));
    setError(null);
  }, [editing]);

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const flag = (k: 'oncePerUser' | 'active' | 'featured', label: string) => (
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
      const saved =
        editing === 'new' ? await api.admin.createBooster(input) : await api.admin.updateBooster((editing as AdminBoosterView).id, input);
      onSaved(saved, editing === 'new');
    } catch (err) {
      setError(errMsg(err, 'Não foi possível salvar o booster.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={editing !== null} title={editing === 'new' ? 'Novo booster' : 'Editar booster'} onClose={onClose} closeButton>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3" noValidate>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Nome" value={form.name} onChange={set('name')} className="col-span-2" hint="Ex.: Gold" />
          <label className="col-span-2 flex flex-col gap-1.5 text-sm">
            <span className="font-medium">Tipo</span>
            <select
              value={form.kind}
              onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as BoosterKind }))}
              className="rounded-control border border-border bg-field px-3 py-2.5"
            >
              <option value="add">Soma ao payout do ativo (ex.: +5%)</option>
              <option value="fixed">Payout fixo em qualquer ativo (ex.: 90%)</option>
            </select>
          </label>
          <Field label={form.kind === 'add' ? 'Aumento (%)' : 'Payout (%)'} inputMode="numeric" value={form.pct} onChange={set('pct')} />
          <Field label="Duração (min)" inputMode="numeric" value={form.duration} onChange={set('duration')} />
          <Field label="Preço (US$)" inputMode="decimal" value={form.price} onChange={set('price')} hint="0: grátis." />
          <Field label="Ordem" inputMode="numeric" value={form.sort} onChange={set('sort')} />
        </div>
        <div className="flex flex-col gap-2">
          {flag('active', 'Ativo (aparece para os clientes)')}
          {flag('featured', 'Destaque "POPULAR"')}
          {flag('oncePerUser', 'Uma vez por cliente')}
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

/** Payout boosters on sale in the sidebar "Booster" panel. */
export function BoostersTab({ onNotice }: { onNotice(m: string): void }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<AdminBoosterView | 'new' | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.admin.boosters().then(
      (boosters) => !cancelled && setState({ status: 'ready', boosters }),
      (err: unknown) => !cancelled && setState({ status: 'error', message: errMsg(err, 'Erro ao carregar os boosters.') }),
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const saved = (b: AdminBoosterView, created: boolean) => {
    setEditing(null);
    setAttempt((a) => a + 1);
    onNotice(created ? `Booster ${b.name} criado.` : `Booster ${b.name} salvo.`);
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="text-sm text-muted">
            Os boosters ativos aparecem no painel "Booster" da lateral. O cliente paga com o saldo real e o payout sobe nas operações da
            conta real até o booster acabar. Um por vez.
          </p>
          <Button onClick={() => setEditing('new')}>Novo booster</Button>
        </div>
      </Card>
      {state.status === 'loading' && (
        <Card>
          <LoadingState label="Carregando boosters…" />
        </Card>
      )}
      {state.status === 'error' && (
        <Card>
          <ErrorState message={state.message} onRetry={() => setAttempt((a) => a + 1)} />
        </Card>
      )}
      {state.status === 'ready' && state.boosters.length === 0 && (
        <Card>
          <EmptyState title="Nenhum booster" hint="Crie o primeiro booster." />
        </Card>
      )}
      {state.status === 'ready' && state.boosters.length > 0 && (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  {['Nome', 'Efeito', 'Duração', 'Preço', 'Vendidos', 'Status', ''].map((h) => (
                    <th key={h} className="px-4 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {state.boosters.map((b) => (
                  <tr key={b.id} className={cx(!b.active && 'opacity-60')}>
                    <td className="px-4 py-2 font-bold">
                      {b.name}
                      {b.featured && <span className="ml-1.5 text-xs text-brand">POPULAR</span>}
                      {b.oncePerUser && <span className="ml-1.5 text-xs text-muted">1x por cliente</span>}
                    </td>
                    <td className="px-4 py-2 font-bold text-warn">{b.kind === 'add' ? `+${b.pct}% no payout` : `payout fixo ${b.pct}%`}</td>
                    <td className="px-4 py-2">{b.durationMin} min</td>
                    <td className="tabular px-4 py-2">{b.priceCents === 0 ? 'Grátis' : formatMoney(b.priceCents)}</td>
                    <td className="tabular px-4 py-2">{b.sold}</td>
                    <td className="px-4 py-2">{b.active ? <span className="text-up">Ativo</span> : 'Inativo'}</td>
                    <td className="px-4 py-2 text-right">
                      <Button variant="secondary" onClick={() => setEditing(b)}>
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
      <BoosterDialog editing={editing} onClose={() => setEditing(null)} onSaved={saved} />
    </div>
  );
}
