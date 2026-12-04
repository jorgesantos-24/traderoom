import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useAuth, useUser } from '../lib/auth';
import { serverClock } from '../lib/clock';
import { TIME_ZONE } from '../lib/format';
import { Link, navigate, useLocation } from '../lib/router';
import { isSoundMuted, setSoundMuted } from '../lib/sound';
import { useTheme } from '../lib/theme';
import { HistoryDrawer } from './HistoryDrawer';
import { AccountSwitcher, DepositButton, ProfileMenu } from './AccountMenu';
import { cx, SwitchPill } from './ui';
import { VIP_IMAGES, VipDialog } from './VipLevels';
import { REFERRAL_IMAGES, ReferralDialog } from './ReferralDialog';
import { preloadImages } from '../lib/preload-images';
import { PromoBonusPopup } from './Coupons';
import { BoosterPanel } from './Boosters';
import { clearBoosters, reloadBoosters, useBoosters, useTicking } from '../lib/boosters';
import { MobileSheet } from './MobileSheet';

export const SUPPORT_EMAIL = 'support@kydeninvest.com';

/** Filled icons, like the Kyden platform's sidebar. */
const ICONS: Record<string, ReactNode> = {
  booster: <path d="M13.5 2 4 13.5h6.5L9.5 22 20 9.5h-6.6L13.5 2z" />,
  wallet: (
    <path d="M5 4h12a2 2 0 0 1 2 2v1H5a1 1 0 0 0 0 2h15a1 1 0 0 1 1 1v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm11 9.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />
  ),
  portfolio: (
    <path d="M9 4h6a2 2 0 0 1 2 2v1h3a1 1 0 0 1 1 1v4H3V8a1 1 0 0 1 1-1h3V6a2 2 0 0 1 2-2zm0 3h6V6H9v1zM3 13.5h7v1.5h4v-1.5h7V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5.5z" />
  ),
  history: <path d="M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zm-1 4v6l5 3 1-1.6-4-2.4V7h-2z" />,
  performance: <path d="M3 4h8v7H3V4zm10 0h8v7h-8V4zM3 13h8v7H3v-7zm10 0h8v7h-8v-7z" />,
  chat: <path d="M4 3h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-5 4v-4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm3 5v2h10V8H7zm0 3.5v2h7v-2H7z" />,
  promo: (
    <path d="M14.5 3.5l6 6-2 1-1.2-1.2-6.8 6.8.7 3.4-1.5 1.5-3.2-3.2-3.3 3.3-1.4-1.4 3.3-3.3L2 13.3l1.5-1.5 3.4.7 6.8-6.8-1.2-1.2 2-1z" />
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="2.2" />
      <circle cx="12" cy="12" r="2.2" />
      <circle cx="19" cy="12" r="2.2" />
    </>
  ),
  admin: <path d="M12 2l8 3.5v6c0 5-3.4 9-8 10.5C7.4 20.5 4 16.5 4 11.5v-6L12 2z" />,
  verified: <path d="M12 2l8 3.5v6c0 5-3.4 9-8 10.5C7.4 20.5 4 16.5 4 11.5v-6L12 2zm-1.2 13.2 5.6-5.6-1.4-1.4-4.2 4.2-2-2-1.4 1.4 3.4 3.4z" />,
  settings: <path d="M10.3 2h3.4l.5 2.6 1.7.7 2.2-1.5 2.4 2.4-1.5 2.2.7 1.7 2.6.5v3.4l-2.6.5-.7 1.7 1.5 2.2-2.4 2.4-2.2-1.5-1.7.7-.5 2.6h-3.4l-.5-2.6-1.7-.7-2.2 1.5-2.4-2.4 1.5-2.2-.7-1.7L2 13.7v-3.4l2.6-.5.7-1.7-1.5-2.2 2.4-2.4 2.2 1.5 1.7-.7.5-2.6zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" />,
  invite: <path d="M9 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm-7 15c0-3.3 3.1-5.5 7-5.5s7 2.2 7 5.5V20H2v-1zm17-11h2v3h3v2h-3v3h-2v-3h-3v-2h3V8z" />,
  vip: <path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 11H5L3 7zm2.3 12.5h13.4V21H5.3v-1.5z" />,
  // Phone bottom bar keeps outline icons.
  '/traderoom': (
    <path
      d="M4 19V5m0 14h16M8 15l3-4 3 2 5-6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  '/wallet': (
    <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <path d="M3 10h18M16 14.5h2" />
    </g>
  ),
};

function NavIcon({ name, className = 'size-6' }: { name: string; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="currentColor">
      {ICONS[name]}
    </svg>
  );
}

type Panel = 'portfolio' | 'support' | 'more' | 'booster';

const PANEL_TITLE: Record<Panel, string> = {
  portfolio: 'Portfólio total',
  support: 'Suporte',
  more: 'Mais',
  booster: 'Booster',
};

/** Sidebar entry: icon over an uppercase two-line label. */
const sideItemCls = (active: boolean) =>
  cx(
    // Entries share the height (up to 70px each) but never squeeze below 50px: past that the bar scrolls.
    'relative mx-1.5 flex max-h-[70px] min-h-[50px] flex-1 shrink-0 basis-0 flex-col items-center justify-center gap-1 rounded-xl px-1 py-1 text-center text-[9px] leading-[1.3] font-medium tracking-[0.03em] uppercase transition-colors',
    active ? 'bg-brand/20 text-text ring-1 ring-brand/40' : 'text-soft/75 hover:bg-white/6 hover:text-text',
  );

/** Bottom tab bar on phones. */
const tabItemCls = (active: boolean) =>
  cx(
    'flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 pt-2 pb-1.5 text-[11px] font-medium',
    active ? 'text-brand' : 'text-muted hover:text-text',
  );

/**
 * Kyden platform layout: header on top, icon sidebar on the left with an optional side panel
 * next to it, the page, and the status footer at the bottom. `fullBleed` lets a page (the
 * traderoom) use the whole window; `headerExtra` sits next to the logo (the asset tabs);
 * `portfolio` is what the "Portfólio total" panel shows (the open positions).
 */
export function AppShell({
  children,
  banner,
  headerExtra,
  portfolio,
  fullBleed = false,
}: {
  children: ReactNode;
  banner?: ReactNode;
  headerExtra?: ReactNode;
  portfolio?: ReactNode;
  fullBleed?: boolean;
}) {
  const user = useUser();
  const { logout } = useAuth();
  const { pathname } = useLocation();
  const [leaving, setLeaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [vipOpen, setVipOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  // Phones: the bottom bar's drawers (the sidebar and its panels are desktop only).
  const [sheet, setSheet] = useState<'booster' | 'more' | null>(null);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const openHistory = useCallback(() => {
    setPanel(null);
    setHistoryOpen(true);
  }, []);
  // The VIP and "Indique e Ganhe" dialogs open with their art already drawn (fetched while the page is idle).
  useEffect(() => preloadImages([...VIP_IMAGES, ...REFERRAL_IMAGES]), []);
  // Boosters belong to the signed-in client: start over when the user changes.
  useEffect(() => {
    clearBoosters();
    void reloadBoosters();
  }, [user.id]);
  const togglePanel = (p: Panel) => {
    setHistoryOpen(false);
    setPanel((cur) => (cur === p ? null : p));
  };

  const onLogout = async () => {
    setLeaving(true);
    try {
      await logout();
    } finally {
      navigate('/login', { replace: true });
    }
  };

  const isAdmin = pathname.startsWith('/admin');

  return (
    <div className={cx('flex flex-col', fullBleed ? 'h-full' : 'min-h-full')}>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-control focus:bg-up focus:px-3 focus:py-2 focus:text-white"
      >
        Pular para o conteúdo
      </a>
      <header className="neon-edge sticky top-0 z-[35] border-b border-border bg-linear-to-r from-bg via-surface to-[#3a1452]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-2 py-1.5 sm:gap-x-3 sm:px-3 md:h-[73px] md:flex-nowrap md:py-0 md:pr-[10px] md:pl-0">
          <Link href="/traderoom" className="flex shrink-0 items-center md:w-[160px] md:pl-[18px]" aria-label="Kyden — início">
            <img src="/brand/kyden-mark.png" alt="" className="size-8 md:size-9" />
            <span className="ml-3 hidden flex-col leading-none md:flex" aria-hidden="true">
              <span className="text-[13px] font-bold tracking-[0.06em] text-muted">KYDEN</span>
              <span className="mt-[2px] text-[4.5px] font-semibold tracking-[0.18em] text-muted">FINANCIAL MARKETS</span>
            </span>
          </Link>
          {/* Phones: wraps to a full-width second row; desktop: next to the logo. */}
          {headerExtra && (
            <div className="order-last flex min-w-0 basis-full items-center gap-2 md:order-none md:flex-1 md:basis-auto md:gap-3">
              {headerExtra}
            </div>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-3">
            <ProfileMenu user={user} onOpenHistory={openHistory} onLogout={() => void onLogout()} leaving={leaving} />
            <AccountSwitcher />
            <DepositButton />
          </div>
        </div>
        {banner}
      </header>
      <div className="relative flex min-h-0 flex-1">
        <nav
          aria-label="Principal"
          className="kd-sidebar relative z-50 hidden w-[80px] shrink-0 flex-col items-stretch gap-0.5 overflow-y-auto pt-2 [scrollbar-width:none] md:flex"
        >
          <Link
            href="/wallet"
            aria-current={pathname === '/wallet' ? 'page' : undefined}
            onClick={() => {
              closeHistory();
              setPanel(null);
            }}
            className={sideItemCls(pathname === '/wallet' && !historyOpen && panel === null)}
          >
            <NavIcon name="wallet" />
            <span>Carteira</span>
          </Link>
          <SideButton
            label="Histórico de trading"
            icon="history"
            active={historyOpen}
            expanded={historyOpen}
            controls="history-drawer"
            onClick={() => {
              setPanel(null);
              setHistoryOpen((v) => !v);
            }}
          />
          <Link
            href="/analises"
            aria-current={pathname === '/analises' ? 'page' : undefined}
            onClick={() => {
              closeHistory();
              setPanel(null);
            }}
            className={sideItemCls(pathname === '/analises' && !historyOpen && panel === null)}
          >
            <NavIcon name="performance" />
            <span>
              Meu
              <br />
              desempenho
            </span>
          </Link>
          <SideDivider />
          <SideButton label="Indique e ganhe" icon="invite" isNew active={inviteOpen} onClick={() => setInviteOpen(true)} />
          <SideButton label="Nível VIP" icon="vip" isNew active={vipOpen} onClick={() => setVipOpen(true)} />
          <SideButton label="Booster" icon="booster" isNew active={panel === 'booster'} onClick={() => togglePanel('booster')} />
          <SideDivider />
          <SideButton label="Suporte" icon="chat" active={panel === 'support'} onClick={() => togglePanel('support')} />
          <SideButton label="Mais" icon="more" active={panel === 'more'} onClick={() => togglePanel('more')} />
          {user.role === 'admin' && <SideDivider />}
          {user.role === 'admin' && (
            <Link
              href="/admin"
              aria-current={isAdmin ? 'page' : undefined}
              onClick={() => setPanel(null)}
              className={sideItemCls(isAdmin && panel === null && !historyOpen)}
            >
              <NavIcon name="admin" />
              Admin
            </Link>
          )}
          <ThemeButton />
        </nav>
        {panel && (
          <aside
            aria-label={PANEL_TITLE[panel]}
            className={cx(
              'relative z-40 hidden shrink-0 flex-col border-r border-border bg-bg md:flex',
              panel === 'booster' ? 'w-[340px]' : 'w-[256px]',
            )}
          >
            <div className="flex h-[56px] shrink-0 items-center justify-between pr-4 pl-[18px]">
              <h2 className="text-[13px] font-normal text-text">{PANEL_TITLE[panel]}</h2>
              <button type="button" aria-label="Fechar painel" onClick={() => setPanel(null)} className="p-1 text-muted hover:text-text">
                <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="3">
                  <path d="M5 5l14 14M19 5L5 19" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
              <PanelBody panel={panel} portfolio={portfolio} isAdmin={user.role === 'admin'} onNavigate={() => setPanel(null)} />
            </div>
          </aside>
        )}
        <div className="pointer-events-none absolute inset-y-0 right-0 left-0 overflow-hidden md:left-[80px]">
          <div className="pointer-events-auto contents">
            <HistoryDrawer open={historyOpen} onClose={closeHistory} />
          </div>
        </div>
        <main
          id="main"
          tabIndex={-1}
          className={cx(
            'min-w-0 flex-1 outline-none',
            fullBleed ? 'min-h-0 max-lg:overflow-y-auto' : 'mx-auto w-full max-w-[1440px] px-3 py-3 sm:px-4 sm:py-4',
          )}
        >
          {children}
        </main>
      </div>
      <VipDialog open={vipOpen} onClose={() => setVipOpen(false)} />
      <ReferralDialog open={inviteOpen} onClose={() => setInviteOpen(false)} />
      <PromoBonusPopup userId={user.id} />
      <StatusFooter />
      <nav
        aria-label="Principal (celular)"
        className="sticky bottom-0 z-50 flex shrink-0 items-stretch justify-around border-t border-border bg-bg pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <Link
          href="/traderoom"
          aria-current={pathname === '/traderoom' ? 'page' : undefined}
          onClick={closeHistory}
          className={tabItemCls(pathname === '/traderoom' && !historyOpen && sheet === null)}
        >
          <NavIcon name="/traderoom" className="size-5" />
          Negociar
        </Link>
        <Link
          href="/wallet"
          aria-current={pathname === '/wallet' ? 'page' : undefined}
          onClick={closeHistory}
          className={tabItemCls(pathname === '/wallet' && !historyOpen && sheet === null)}
        >
          <NavIcon name="/wallet" className="size-5" />
          Carteira
        </Link>
        <MobileBoosterTab
          open={sheet === 'booster'}
          onClick={() => {
            closeHistory();
            setSheet('booster');
          }}
        />
        <button
          type="button"
          aria-expanded={historyOpen}
          aria-controls="history-drawer"
          onClick={() => setHistoryOpen((v) => !v)}
          className={tabItemCls(historyOpen)}
        >
          <NavIcon name="history" className="size-5" />
          Histórico
        </button>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={sheet === 'more'}
          onClick={() => {
            closeHistory();
            setSheet('more');
          }}
          className={tabItemCls(sheet === 'more' || ['/analises', '/verification', '/admin'].includes(pathname))}
        >
          <NavIcon name="more" className="size-5" />
          Mais
        </button>
      </nav>
      <MobileSheet open={sheet === 'booster'} title="Booster" onClose={() => setSheet(null)}>
        <BoosterPanel />
      </MobileSheet>
      <MobileSheet open={sheet === 'more'} title="Mais" onClose={() => setSheet(null)}>
        <MobileMoreMenu
          isAdmin={user.role === 'admin'}
          onClose={() => setSheet(null)}
          onInvite={() => {
            setSheet(null);
            setInviteOpen(true);
          }}
          onVip={() => {
            setSheet(null);
            setVipOpen(true);
          }}
        />
      </MobileSheet>
    </div>
  );
}

/** "Booster" in the phone bar: the bolt glows and a dot shows while one is running. */
function MobileBoosterTab({ open, onClick }: { open: boolean; onClick(): void }) {
  const data = useBoosters();
  const now = useTicking(data?.active != null);
  const running = data?.active != null && Date.parse(data.active.endsAt) > now;
  return (
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={onClick} className={tabItemCls(open)}>
      <span className="relative">
        <NavIcon name="booster" className={cx('size-5', running && 'text-warn drop-shadow-[0_0_6px_rgb(255_196_0/0.7)]')} />
        {running ? (
          <span aria-hidden="true" className="absolute -top-0.5 -right-1 size-2 rounded-full bg-up ring-2 ring-bg" />
        ) : (
          <span aria-hidden="true" className="absolute -top-1.5 left-3.5 rounded-full bg-up px-1 text-[7px] leading-[11px] font-bold text-white">
            NEW
          </span>
        )}
      </span>
      {running ? <span className="text-warn">Ativo</span> : 'Booster'}
    </button>
  );
}

/** The phone "Mais" drawer: everything the desktop sidebar has besides the bottom bar's tabs. */
function MobileMoreMenu({
  isAdmin,
  onClose,
  onInvite,
  onVip,
}: {
  isAdmin: boolean;
  onClose(): void;
  onInvite(): void;
  onVip(): void;
}) {
  const go = (href: string) => {
    onClose();
    navigate(href);
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={onInvite}
          className="relative flex flex-col items-start gap-2 overflow-hidden rounded-[14px] border border-up/30 bg-gradient-to-br from-up/20 to-up/5 p-3.5 text-left active:scale-[0.98]"
        >
          <NewTag />
          <span className="grid size-9 place-items-center rounded-full bg-up/20 text-up">
            <NavIcon name="invite" className="size-5" />
          </span>
          <span className="text-[14px] font-bold">Indique e ganhe</span>
          <span className="text-[11.5px] leading-snug text-muted">1% de cada depósito dos seus amigos</span>
        </button>
        <button
          type="button"
          onClick={onVip}
          className="relative flex flex-col items-start gap-2 overflow-hidden rounded-[14px] border border-warn/30 bg-gradient-to-br from-warn/20 to-warn/5 p-3.5 text-left active:scale-[0.98]"
        >
          <NewTag />
          <span className="grid size-9 place-items-center rounded-full bg-warn/20 text-warn">
            <NavIcon name="vip" className="size-5" />
          </span>
          <span className="text-[14px] font-bold">Nível VIP</span>
          <span className="text-[11.5px] leading-snug text-muted">Payout maior a cada nível</span>
        </button>
      </div>
      <div className="flex flex-col overflow-hidden rounded-[14px] border border-white/8 bg-white/[0.03]">
        <MoreRow icon="performance" label="Meu desempenho" hint="Resultados e estatísticas" onClick={() => go('/analises')} />
        <MoreRow icon="verified" label="Verificação de conta" hint="Envie seus documentos para sacar" onClick={() => go('/verification')} />
        <MoreRow icon="chat" label="Suporte" hint={SUPPORT_EMAIL} href={`mailto:${SUPPORT_EMAIL}`} />
        {isAdmin && <MoreRow icon="settings" label="Admin" hint="Painel da corretora" onClick={() => go('/admin')} />}
      </div>
    </div>
  );
}

function NewTag() {
  return <span className="absolute top-2.5 right-2.5 rounded-full bg-up px-1.5 text-[9px] leading-[15px] font-bold text-white">NEW</span>;
}

function MoreRow({ icon, label, hint, onClick, href }: { icon: string; label: string; hint: string; onClick?(): void; href?: string }) {
  const body = (
    <>
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-white/6 text-soft">
        <NavIcon name={icon} className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold">{label}</span>
        <span className="block truncate text-[12px] text-muted">{hint}</span>
      </span>
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 shrink-0 text-muted" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 6l6 6-6 6" />
      </svg>
    </>
  );
  const cls = 'flex min-h-[60px] items-center gap-3 border-b border-white/6 px-3.5 py-2.5 text-left last:border-b-0 active:bg-white/6';
  return href ? (
    <a href={href} className={cls}>
      {body}
    </a>
  ) : (
    <button type="button" onClick={onClick} className={cls}>
      {body}
    </button>
  );
}

function SideButton({
  label,
  icon,
  active,
  onClick,
  expanded,
  controls,
  isNew = false,
}: {
  label: string;
  icon: string;
  /** A small "NEW" tag on the icon, for recently launched entries. */
  isNew?: boolean;
  active: boolean;
  onClick(): void;
  expanded?: boolean;
  controls?: string;
}) {
  const [first, ...rest] = label.split(' ');
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={expanded === undefined ? active : undefined}
      aria-expanded={expanded}
      aria-controls={controls}
      aria-label={label}
      className={sideItemCls(active)}
    >
      <span className="relative">
        <NavIcon name={icon} />
        {isNew && (
          <span className="absolute -top-1 left-4 rounded-full bg-up px-1 text-[7.5px] leading-[12px] font-bold text-white normal-case">
            NEW
          </span>
        )}
      </span>
      <span aria-hidden="true">
        {first}
        {rest.length > 0 && (
          <>
            <br />
            {rest.join(' ')}
          </>
        )}
      </span>
    </button>
  );
}

/** Thin line between groups of the sidebar. */
function SideDivider() {
  return <hr aria-hidden="true" className="mx-4 my-1 shrink-0 border-0 border-t border-white/10" />;
}

/** Bottom of the sidebar, always in view; phones have it in the profile panel. */
function ThemeButton() {
  const { neon, toggle } = useTheme();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={neon}
      aria-label="Tema neon"
      title={neon ? 'Desativar o tema neon' : 'Ativar o tema neon'}
      onClick={toggle}
      className="theme-button sticky bottom-0 mt-auto flex h-[66px] w-full shrink-0 flex-col items-center justify-center gap-1.5 border-t border-border text-center text-[9.5px] leading-[1.35] font-medium tracking-[0.02em] text-soft uppercase hover:text-text"
      data-testid="theme-toggle"
    >
      <SwitchPill on={neon} />
      <span aria-hidden="true">Tema neon</span>
    </button>
  );
}

function PanelBody({
  panel,
  portfolio,
  isAdmin,
  onNavigate,
}: {
  panel: Panel;
  portfolio: ReactNode;
  isAdmin: boolean;
  onNavigate(): void;
}) {
  const linkCls = 'flex items-center rounded-control px-3 py-2.5 text-[13px] text-text hover:bg-field';
  switch (panel) {
    case 'portfolio':
      return <>{portfolio}</>;
    case 'support':
      return (
        <div className="flex flex-col gap-3 px-1.5 text-[13px] text-muted">
          <p>Fale com o suporte por e-mail. Atendemos todo dia, a toda hora.</p>
          <a
            href={`mailto:${SUPPORT_EMAIL}`}
            className="rounded-control bg-down px-3 py-2.5 text-center text-xs font-bold text-white uppercase hover:brightness-110"
          >
            Suporte
          </a>
          <a href={`mailto:${SUPPORT_EMAIL}`} className="text-text hover:underline">
            {SUPPORT_EMAIL}
          </a>
        </div>
      );
    case 'booster':
      return <BoosterPanel />;
    case 'more':
      return (
        <div className="flex flex-col gap-0.5">
          <Link href="/wallet" onClick={onNavigate} className={linkCls}>
            Carteira
          </Link>
          <Link href="/verification" onClick={onNavigate} className={linkCls}>
            Verificação de conta
          </Link>
          <Link href="/analises" onClick={onNavigate} className={linkCls}>
            Meu desempenho
          </Link>
          {isAdmin && (
            <Link href="/admin" onClick={onNavigate} className={linkCls}>
              Admin
            </Link>
          )}
        </div>
      );
  }
}

const FOOTER_FMT = new Intl.DateTimeFormat('pt-BR', {
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZone: TIME_ZONE,
  timeZoneName: 'shortOffset',
});

/** "9 NOVEMBRO, 19:57:05" and "(UTC-3)", in Brasília time like the chart. */
export function footerClock(ms: number): { text: string; zone: string } {
  const parts = Object.fromEntries(FOOTER_FMT.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const zone = `(${(parts['timeZoneName'] ?? 'GMT').replace('GMT', 'UTC')})`;
  return {
    text: `${parts['day']} ${(parts['month'] ?? '').toUpperCase()}, ${parts['hour']}:${parts['minute']}:${parts['second']}`,
    zone,
  };
}

/** Bottom status bar: support, sound, full screen and the current time. */
function StatusFooter() {
  const [now, setNow] = useState(() => serverClock.serverNow());
  const [muted, setMuted] = useState(isSoundMuted);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const id = setInterval(() => setNow(serverClock.serverNow()), 1000);
    const onFs = () => setFull(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      clearInterval(id);
      document.removeEventListener('fullscreenchange', onFs);
    };
  }, []);
  const clock = footerClock(now);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };

  return (
    <footer className="hidden h-[36px] shrink-0 items-center gap-3 bg-bg pr-3 pl-3 text-[13px] md:flex">
      <span className="flex items-center gap-1.5 text-soft">
        <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[15px]" fill="currentColor">
          <path d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm.1 13.6a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM12 6c-2 0-3.5 1.2-3.6 3.1h2.2c.1-.8.6-1.2 1.4-1.2.8 0 1.3.5 1.3 1.1 0 .6-.3.9-1.1 1.4-.9.6-1.3 1.2-1.2 2.4v.5h2.1v-.4c0-.7.3-1 1.1-1.5.9-.6 1.5-1.3 1.5-2.4C15.7 7.2 14.2 6 12 6z" />
        </svg>
        <a href={`mailto:${SUPPORT_EMAIL}`} className="hover:underline">
          {SUPPORT_EMAIL}
        </a>
      </span>
      <div className="ml-auto flex items-center gap-5 text-muted">
        <button
          type="button"
          aria-label={muted ? 'Ligar som' : 'Desligar som'}
          aria-pressed={muted}
          title={muted ? 'Ligar som' : 'Desligar som'}
          onClick={() => {
            setSoundMuted(!muted);
            setMuted(!muted);
          }}
          className="hover:text-text"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="currentColor">
            <path d="M3 9h4l5-4v14l-5-4H3V9z" />
            {muted ? (
              <path d="M16 9l5 6m0-6l-5 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            ) : (
              <path
                d="M15 8.5a5 5 0 0 1 0 7M17.5 6a8.5 8.5 0 0 1 0 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            )}
          </svg>
        </button>
        <Link href="/verification" aria-label="Configurações da conta" title="Configurações da conta" className="hover:text-text">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="currentColor">
            <path
              d="M10.3 2h3.4l.5 2.6c.6.2 1.2.5 1.7.9l2.5-.9 1.7 2.9-2 1.8c.1.6.1 1.2 0 1.8l2 1.8-1.7 2.9-2.5-.9c-.5.4-1.1.7-1.7.9l-.5 2.6h-3.4l-.5-2.6a7 7 0 0 1-1.7-.9l-2.5.9-1.7-2.9 2-1.8a6 6 0 0 1 0-1.8l-2-1.8 1.7-2.9 2.5.9c.5-.4 1.1-.7 1.7-.9l.5-2.6zM12 8.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"
              transform="translate(0 1)"
            />
          </svg>
        </Link>
        <span className="tabular whitespace-nowrap">
          <span className="text-muted">HORA ATUAL: </span>
          <span className="text-text">{clock.text}</span> <span className="text-muted">{clock.zone}</span>
        </span>
        <button
          type="button"
          aria-label={full ? 'Sair da tela cheia' : 'Tela cheia'}
          title={full ? 'Sair da tela cheia' : 'Tela cheia'}
          onClick={toggleFull}
          className="hover:text-text"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M4 4l5 5M20 4l-5 5M20 20l-5-5M4 20l5-5" />
          </svg>
        </button>
      </div>
    </footer>
  );
}

/** Fixed under the header while the selected asset (or the whole feed) has no fresh price. */
export function StaleBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div role="alert" className="border-t border-warn/40 bg-warn/10 px-4 py-2 text-center text-sm text-warn" data-testid="stale-banner">
      {message}
    </div>
  );
}
