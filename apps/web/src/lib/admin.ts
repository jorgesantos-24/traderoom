import { PREMIUM_INDICATOR_LABEL, type AuditAction, type AuditEntryView } from '@traderoom/shared';
import { formatMoney, formatSignedMoney } from './format';

export const AUDIT_LABEL: Record<AuditAction, string> = {
  'user.credit': 'Crédito de saldo',
  'user.debit': 'Débito de saldo',
  'user.block': 'Bloqueio de usuário',
  'user.unblock': 'Desbloqueio de usuário',
  'asset.update': 'Alteração de ativo',
  'withdrawal.approve': 'Saque aprovado',
  'withdrawal.reject': 'Saque recusado',
  'kyc.approve': 'Verificação aprovada',
  'kyc.reject': 'Verificação recusada',
  'otc.override': 'Intervenção no preço OTC',
  'otc.override.release': 'Intervenção OTC solta',
  'indicator.grant': 'Indicador liberado',
  'indicator.revoke': 'Indicador retirado',
  'coupon.create': 'Cupom criado',
  'coupon.update': 'Cupom alterado',
  'booster.create': 'Booster criado',
  'booster.update': 'Booster alterado',
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

/** One readable line per audit entry; unknown shapes fall back to the raw JSON. */
export function describeAudit(e: Pick<AuditEntryView, 'action' | 'payload'>): string {
  const p = e.payload;
  switch (e.action) {
    case 'user.credit':
    case 'user.debit': {
      const delta = num(p.deltaCents);
      const before = num(p.balanceBefore);
      const after = num(p.balanceAfter);
      if (delta === null || before === null || after === null) break;
      const note = str(p.note);
      return `${str(p.email)}: ${formatSignedMoney(delta)} (saldo ${formatMoney(before)} → ${formatMoney(after)})${note ? ` — “${note}”` : ''}`;
    }
    case 'user.block':
    case 'user.unblock':
      if (!str(p.email)) break;
      return str(p.email);
    case 'kyc.approve':
      if (!str(p.email)) break;
      return str(p.email);
    case 'kyc.reject':
      if (!str(p.email)) break;
      return `${str(p.email)}${str(p.reason) ? ` — “${str(p.reason)}”` : ''}`;
    case 'otc.override':
      if (!str(p.symbol)) break;
      return `${str(p.symbol)}: fechar em ${str(p.targetPrice)} (base ${str(p.basePrice)}) às ${num(p.candleCloseMs) === null ? '?' : new Date(num(p.candleCloseMs) as number).toLocaleTimeString('pt-BR')}`;
    case 'indicator.grant':
    case 'indicator.revoke': {
      const ind = str(p.indicator);
      if (!str(p.email) || !ind) break;
      return `${str(p.email)}: ${(PREMIUM_INDICATOR_LABEL as Record<string, string>)[ind] ?? ind}`;
    }
    case 'booster.create':
    case 'booster.update':
      if (!str(p.name)) break;
      return `${str(p.name)}: ${p.kind === 'fixed' ? '' : '+'}${String(p.pct)}% por ${String(p.durationMin)} min, ${formatMoney(num(p.priceCents) ?? 0)}${p.active === false ? ' (inativo)' : ''}`;
    case 'coupon.create':
    case 'coupon.update':
      if (!str(p.code)) break;
      return `${str(p.code)}: +${String(p.pct)}%, mínimo ${formatMoney(num(p.minDepositCents) ?? 0)}, máximo ${formatMoney(num(p.maxBonusCents) ?? 0)}, ${String(p.rolloverMultiplier)}x${p.active === false ? ' (inativo)' : ''}`;
    case 'otc.override.release':
      if (!str(p.symbol)) break;
      return `${str(p.symbol)}: alvo ${str(p.targetPrice)} solto`;
    case 'asset.update': {
      const b = obj(p.before);
      const a = obj(p.after);
      const parts: string[] = [];
      if (b.payoutPct !== a.payoutPct) parts.push(`payout ${String(b.payoutPct)}% → ${String(a.payoutPct)}%`);
      if (b.enabled !== a.enabled) parts.push(a.enabled ? 'ativado' : 'desativado');
      if (a.otcVolPctHour !== undefined && b.otcVolPctHour !== a.otcVolPctHour)
        parts.push(`volatilidade ${String(b.otcVolPctHour)}%/h → ${String(a.otcVolPctHour)}%/h`);
      if (!str(p.symbol)) break;
      return `${str(p.symbol)}: ${parts.join(', ') || 'sem mudança'}`;
    }
  }
  return JSON.stringify(p);
}

export function auditLabel(action: string): string {
  return (AUDIT_LABEL as Record<string, string>)[action] ?? action;
}
