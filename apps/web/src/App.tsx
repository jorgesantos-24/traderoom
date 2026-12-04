import { lazy, Suspense, useEffect } from 'react';
import { LoginSplash, SplashScreen } from './components/SplashScreen';
import { ErrorState } from './components/ui';
import { splashRequested } from './lib/splash';
import { inviteCodeFromPath, saveInviteCode } from './lib/invite';
import { useAuth } from './lib/auth';
import { navigate, useLocation } from './lib/router';
import { SessionDataProvider } from './lib/session-data';
import { ForgotPage, LoginPage, RegisterPage, ResetPage } from './pages/AuthPages';
import { NotFoundPage } from './pages/NotFoundPage';

// The signed-in area carries the chart library; the login screens load without it.
const TraderoomPage = lazy(() => import('./pages/TraderoomPage').then((m) => ({ default: m.TraderoomPage })));
const WalletPage = lazy(() => import('./pages/WalletPage').then((m) => ({ default: m.WalletPage })));
const VerificationPage = lazy(() => import('./pages/VerificationPage').then((m) => ({ default: m.VerificationPage })));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })));
const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })));
const AdminOtcOverridePage = lazy(() => import('./pages/AdminOtcOverride').then((m) => ({ default: m.AdminOtcOverridePage })));

const PUBLIC = { '/login': LoginPage, '/register': RegisterPage, '/forgot': ForgotPage, '/reset': ResetPage } as const;
const PRIVATE = {
  '/traderoom': TraderoomPage,
  '/wallet': WalletPage,
  '/analises': AnalyticsPage,
  '/admin': AdminPage,
  '/admin/otc-override': AdminOtcOverridePage,
  '/verification': VerificationPage,
} as const;

const TITLES: Record<string, string> = {
  '/login': 'Entrar',
  '/register': 'Criar conta',
  '/forgot': 'Recuperar senha',
  '/reset': 'Nova senha',
  '/traderoom': 'Negociar',
  '/wallet': 'Carteira',
  '/analises': 'Análises de operações',
  '/admin': 'Admin',
  '/admin/otc-override': 'Intervenção OTC',
  '/verification': 'Verificação de conta',
};

function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}

export function App() {
  const { state, retry } = useAuth();
  const { pathname, search } = useLocation();
  // Read once per render; the welcome screen clears it when it fades out.
  const splash = splashRequested();

  useEffect(() => {
    const t = TITLES[pathname];
    document.title = t ? `${t} · Kyden` : 'Kyden';
  }, [pathname]);

  if (state.status === 'loading') return <SplashScreen message="Carregando…" />;
  if (state.status === 'error') return <ErrorState message={state.message} onRetry={retry} className="h-full" />;

  // History is now a side panel; old links land on the trading screen.
  if (pathname === '/history') return <Redirect to="/traderoom" />;
  if (pathname === '/') return <Redirect to={state.status === 'authed' ? '/traderoom' : '/login'} />;
  // Invite link: keep the code for the signup, then show the signup form.
  const invite = inviteCodeFromPath(pathname);
  if (invite) {
    if (state.status !== 'authed') saveInviteCode(invite);
    return <Redirect to={state.status === 'authed' ? '/traderoom' : '/register'} />;
  }

  const Public = PUBLIC[pathname as keyof typeof PUBLIC];
  if (Public) {
    // Signed-in users skip login/register; reset stays reachable (the link may be for another account).
    if (state.status === 'authed' && pathname !== '/reset') return <Redirect to="/traderoom" />;
    return <Public />;
  }

  const Private = PRIVATE[pathname as keyof typeof PRIVATE];
  if (Private) {
    if (state.status !== 'authed') {
      const next = encodeURIComponent(pathname + (search.size > 0 ? `?${search}` : ''));
      return <Redirect to={`/login?next=${next}`} />;
    }
    return (
      // Keyed by user so nothing from a previous session (feed, wallet) survives a re-login.
      <SessionDataProvider key={state.user.id}>
        <Suspense fallback={splash ? null : <SplashScreen message="Carregando…" />}>
          <Private />
        </Suspense>
        {splash && <LoginSplash />}
      </SessionDataProvider>
    );
  }

  return <NotFoundPage />;
}
