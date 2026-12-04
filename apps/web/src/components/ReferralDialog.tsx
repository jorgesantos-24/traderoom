import { useEffect, useState } from 'react';
import { BONUS_ROLLOVER, REFERRAL_REWARD_CENTS, referralPath, type ReferralSummary } from '@traderoom/shared';
import { api, ApiError } from '../lib/api';
import { formatMoney } from '../lib/format';
import { Dialog } from './Dialog';
import { cx, Spinner } from './ui';

const REWARD = formatMoney(REFERRAL_REWARD_CENTS);

const DATE = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });

export const inviteLink = (code: string): string => `${window.location.origin}${referralPath(code)}`;

export const whatsappUrl = (link: string): string =>
  `https://wa.me/?text=${encodeURIComponent(`Estou operando na KydenInvest e quero te convidar. Crie sua conta pelo meu link e ganhe até 100% de bônus no primeiro depósito: ${link}`)}`;

function WhatsIcon({ className = 'size-[18px]' }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M3.5 20.5l1.3-4.2A8.5 8.5 0 1 1 8 19.4l-4.5 1.1z" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  );
}

/** "Indique e ganhe": invite link, how it works, and the friends who signed up with it. */
const REFERRAL_BANNER = '/indique/indique.webp';

/** Every image of the dialog, preloaded by AppShell so it opens with them drawn. */
export const REFERRAL_IMAGES: readonly string[] = [REFERRAL_BANNER];

export function ReferralDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const [data, setData] = useState<ReferralSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    api
      .referrals()
      .then((d) => alive && setData(d))
      .catch((err: unknown) => alive && setError(err instanceof ApiError ? err.message : 'Não foi possível carregar suas indicações.'));
    return () => {
      alive = false;
    };
  }, [open]);

  const link = data ? inviteLink(data.code) : '';
  const copy = () => {
    if (!link) return;
    void navigator.clipboard?.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };
  const share = () => link && window.open(whatsappUrl(link), '_blank', 'noopener');

  const green = 'bg-up text-white shadow-[0_0_18px_-6px_var(--color-up)] hover:brightness-110 disabled:opacity-50';

  return (
    <Dialog open={open} title="Indique e Ganhe" onClose={onClose} wide closeButton>
      {/* The banner carries its own headline; the text below is for screen readers. */}
      <figure className="overflow-hidden rounded-[16px]">
        <img src={REFERRAL_BANNER} alt="" width={1465} height={714} className="block h-auto w-full" />
        <figcaption className="sr-only">
          Indique um amigo e ganhe {REWARD}. Seu amigo ganha até 100% de bônus no primeiro depósito.
          Compartilhe a KydenInvest com quem você confia.
        </figcaption>
      </figure>

      {/* Link */}
      <div>
        <p className="mb-1.5 text-[13px] text-muted">Seu link de convite</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            readOnly
            value={link || 'Carregando…'}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Seu link de convite"
            className="min-w-0 flex-1 rounded-control border border-border bg-field px-3 py-2.5 text-[14px] text-soft outline-none"
          />
          <button
            type="button"
            onClick={share}
            disabled={!link}
            className={cx('inline-flex items-center justify-center gap-2 rounded-control px-4 py-2.5 text-[14px] font-bold', green)}
          >
            <WhatsIcon className="size-4" /> Enviar pelo WhatsApp
          </button>
          <button
            type="button"
            onClick={copy}
            disabled={!link}
            className="inline-flex items-center justify-center gap-2 rounded-control border border-border px-4 py-2.5 text-[14px] font-bold hover:bg-white/5 disabled:opacity-50"
          >
            <CopyIcon /> {copied ? 'Copiado!' : 'Copiar link'}
          </button>
        </div>
      </div>

      {/* How it works */}
      <div>
        <h3 className="mb-3 text-[16px] font-bold">Como funciona</h3>
        <ol className="grid gap-3 sm:grid-cols-3">
          {[
            'Envie seu link para um amigo de confiança',
            'Ele cria a conta pelo link e ganha até 100% de bônus no primeiro depósito',
            `Você ganha ${REWARD} no saldo real quando ele fizer o primeiro depósito`,
          ].map((t, i) => (
            <li key={t} className="flex gap-3 rounded-card border border-border p-4 text-[14px] leading-snug">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-up/15 text-[12px] font-bold text-up">
                {i + 1}
              </span>
              {t}
            </li>
          ))}
        </ol>
      </div>

      {/* Friends */}
      <div>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-[16px] font-bold">Seus amigos</h3>
          {data && (
            <span className="rounded-full border border-up/40 bg-up/10 px-3 py-1 text-[12px] font-bold text-up">
              Você já ganhou {formatMoney(data.earnedCents)}
            </span>
          )}
        </div>
        {error ? (
          <p className="rounded-card border border-down/40 bg-down/10 p-4 text-[14px] text-down">{error}</p>
        ) : !data ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : data.friends.length === 0 ? (
          <p className="rounded-card border border-dashed border-border p-5 text-[14px] leading-relaxed text-muted">
            Você ainda não convidou ninguém. Mande seu link para alguém de confiança: quando a pessoa fizer o primeiro depósito, você recebe{' '}
            {REWARD} no seu saldo real.
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-card border border-border">
            {data.friends.map((f, i) => (
              <li key={`${f.name}-${i}`} className="flex items-center gap-3 px-4 py-3 text-[14px]">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-field font-bold text-soft">
                  {f.name.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">{f.name}</p>
                  <p className="text-[12px] text-muted">Entrou em {DATE.format(new Date(f.joinedAt))}</p>
                </div>
                <div className="text-right">
                  {f.earnedCents > 0 && <p className="font-bold text-up">+{formatMoney(f.earnedCents)}</p>}
                  {!f.deposited && <p className="text-[12px] text-muted">Ainda não depositou</p>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="text-[12px] leading-relaxed text-muted">
        Seus {REWARD} caem no saldo real assim que o primeiro depósito do amigo é pago, uma vez por amigo, e podem ser usados
        para operar ou sacar. Se esse depósito for estornado, os {REWARD} são retirados. Contas criadas da mesma rede de quem convidou não contam como
        indicação. Bônus do amigo no primeiro depósito: +25% a partir de US$ 100, +50% a partir de US$ 500 e +100% a partir de
        US$ 1.000. O bônus fica na carteira bônus do amigo e passa para a carteira real depois que ele operar {BONUS_ROLLOVER}x o
        valor do bônus na conta real.
      </p>
    </Dialog>
  );
}
