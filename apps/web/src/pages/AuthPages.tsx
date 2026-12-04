import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ForgotInput, RegisterInput, ResetInput, TokenSchema } from '@traderoom/shared';
import type { z } from 'zod';
import { Button, Card, Field, FormMessage } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Link, navigate, safeNext, useLocation } from '../lib/router';
import { requestSplash } from '../lib/splash';
import { clearInviteCode, readInviteCode } from '../lib/invite';
import { useTheme } from '../lib/theme';

type Errors = Record<string, string | undefined>;

/** First message per field from a zod error, for inline display. */
function fieldErrors(err: z.ZodError): Errors {
  const out: Errors = {};
  for (const issue of err.issues) {
    const key = String(issue.path[0] ?? '_');
    out[key] ??= issue.message;
  }
  return out;
}

const apiMessage = (err: unknown) => (err instanceof ApiError ? err.message : 'Algo deu errado. Tente novamente.');

const HIGHLIGHTS: Array<{ title: string; text: string; icon: ReactNode }> = [
  {
    title: 'Mercado 24/7',
    text: 'Cripto e OTC a qualquer hora',
    icon: (
      <>
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v4l3 2" />
      </>
    ),
  },
  {
    title: 'Pix na hora',
    text: 'Depósitos e saques em reais',
    icon: <path d="M13 3 4 14h7l-1 7 9-11h-7l1-7z" />,
  },
  {
    title: 'Conta demo',
    text: 'US$ 10.000 para treinar',
    icon: (
      <>
        <rect x="3" y="6" width="18" height="13" rx="2" />
        <path d="M3 10h18M16 14.5h2" />
      </>
    ),
  },
];

/** Left half on large screens: the brand, a headline and what the platform offers. */
function AuthHero() {
  const { neon } = useTheme();
  return (
    <aside className="relative hidden h-dvh min-h-[560px] flex-col justify-between gap-6 overflow-hidden px-10 py-8 lg:sticky lg:top-0 lg:flex xl:px-14 xl:py-10">
      <img src="/brand/kyden-logo.png" alt="Kyden Financial Markets" className="relative h-10 w-auto self-start xl:h-12" />
      <div className="relative max-w-xl">
        <p className="fade-up mb-4 inline-flex items-center gap-2 rounded-full border border-brand/25 bg-brand/[0.08] px-3 py-1 text-xs font-medium text-brand">
          <span className="size-1.5 animate-pulse rounded-full bg-brand" />
          Mercados abertos agora
        </p>
        <h2
          className="display-title fade-up text-5xl leading-[1.12] [@media(min-height:880px)]:xl:text-6xl"
          style={{ animationDelay: '80ms' }}
        >
          Opere os mercados com <span className="text-gradient">velocidade de verdade.</span>
        </h2>
        <p className="fade-up mt-4 max-w-md text-base text-soft" style={{ animationDelay: '160ms' }}>
          Ordens em segundos, gráficos ao vivo e dinheiro entrando e saindo por Pix.
        </p>
        {/* The K takes the height the rest of the column leaves free, so everything fits. */}
        {neon && (
          <img
            src="/theme/kyden-k.webp"
            alt=""
            className="fade-up mt-4 h-[min(100dvh-505px,240px)] w-auto [@media(min-height:880px)]:h-[min(100dvh-600px,280px)] drop-shadow-[0_16px_40px_rgb(10_0_30/0.8)]"
            style={{ animationDelay: '240ms' }}
          />
        )}
      </div>
      <ul className="relative grid grid-cols-3 gap-3">
        {HIGHLIGHTS.map((h, i) => (
          <li
            key={h.title}
            className="fade-up rounded-control border border-border bg-surface/85 p-3"
            style={{ animationDelay: `${320 + i * 80}ms` }}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="mb-2 size-5 text-brand"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {h.icon}
            </svg>
            <div className="text-sm font-semibold">{h.title}</div>
            <div className="text-xs text-muted">{h.text}</div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: string; children: ReactNode; footer?: ReactNode }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { neon } = useTheme();
  useEffect(() => headingRef.current?.focus(), []);
  return (
    <div className="relative grid min-h-full lg:grid-cols-[minmax(0,1.15fr)_minmax(420px,1fr)]">
      <div className="auth-backdrop" />
      <AuthHero />
      <main className="relative flex items-center justify-center px-4 py-10 sm:px-8">
        <div className="w-full max-w-[400px]">
          <div className="mb-6 flex flex-col items-center justify-center gap-3 lg:hidden">
            {neon && <img src="/theme/kyden-k.webp" alt="" className="h-28 w-auto" />}
            <img src="/brand/kyden-logo.png" alt="Kyden Financial Markets" className="h-10 w-auto" />
          </div>
          <Card className="fade-up p-6 sm:p-8">
            <h1 ref={headingRef} tabIndex={-1} className="display-title text-3xl outline-none">
              {title}
            </h1>
            {subtitle && <p className="mt-1.5 text-sm text-muted">{subtitle}</p>}
            <div className="mt-6">{children}</div>
          </Card>
          {footer && <div className="mt-5 rounded-control bg-bg/75 px-3 py-2 text-center text-sm text-soft">{footer}</div>}
          <p className="mt-4 rounded-control bg-bg/75 px-3 py-2 text-center text-[11px] leading-relaxed text-soft">
            Negociar envolve risco. Opere apenas com valores que você pode perder.
          </p>
        </div>
      </main>
    </div>
  );
}

/** Password input with a show/hide toggle. */
function PasswordField(props: Omit<Parameters<typeof Field>[0], 'type' | 'trailing'>) {
  const [show, setShow] = useState(false);
  return (
    <Field
      {...props}
      type={show ? 'text' : 'password'}
      trailing={
        <button
          type="button"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? 'Ocultar senha' : 'Mostrar senha'}
          aria-pressed={show}
          className="grid size-9 place-items-center rounded-control text-muted hover:bg-border/50 hover:text-text"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
            <circle cx="12" cy="12" r="3" />
            {show && <path d="M4 4l16 16" />}
          </svg>
        </button>
      }
    />
  );
}

const linkCls = 'font-medium text-brand hover:underline';

export function LoginPage() {
  const { login, state } = useAuth();
  const { search } = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = safeNext(search.get('next'));

  const notice =
    state.status === 'anon' && state.expired
      ? 'Sua sessão expirou. Entre novamente.'
      : search.get('registered')
        ? 'Conta criada. Entre para continuar.'
        : search.get('reset')
          ? 'Senha alterada. Entre com a nova senha.'
          : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Informe e-mail e senha.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
      requestSplash();
      navigate(next, { replace: true });
    } catch (err) {
      setError(apiMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="Entrar"
      subtitle="Acesse sua conta para negociar."
      footer={
        <>
          Não tem conta?{' '}
          <Link href="/register" className={linkCls}>
            Criar conta
          </Link>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
        {notice && <FormMessage tone="info">{notice}</FormMessage>}
        <Field label="E-mail" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <PasswordField
          label="Senha"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <Button type="submit" busy={busy} className="mt-1 w-full py-3 text-base">
          Entrar
        </Button>
        <Link href="/forgot" className={`${linkCls} self-center text-sm`}>
          Esqueci minha senha
        </Link>
      </form>
    </AuthLayout>
  );
}

export function RegisterPage() {
  const [invited] = useState(() => readInviteCode() !== null);
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '' });
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = RegisterInput.safeParse(form);
    const errs: Errors = parsed.success ? {} : fieldErrors(parsed.error);
    if (form.confirm !== form.password) errs.confirm = 'As senhas não conferem.';
    setErrors(errs);
    if (!parsed.success || errs.confirm) return;
    setBusy(true);
    setError(null);
    try {
      await api.register(parsed.data.name, parsed.data.email, parsed.data.password, readInviteCode());
      clearInviteCode();
      navigate('/login?registered=1', { replace: true });
    } catch (err) {
      setError(apiMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="Criar conta"
      footer={
        <>
          Já tem conta?{' '}
          <Link href="/login" className={linkCls}>
            Entrar
          </Link>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
        {invited && (
          <p className="flex items-center gap-2 rounded-control border border-up/40 bg-up/10 px-3 py-2 text-sm text-up">
            <span aria-hidden="true">🎁</span> Você foi convidado por um amigo.
          </p>
        )}
        <Field label="Nome" autoComplete="name" required value={form.name} onChange={set('name')} error={errors.name} />
        <Field label="E-mail" type="email" autoComplete="email" required value={form.email} onChange={set('email')} error={errors.email} />
        <PasswordField
          label="Senha"
          autoComplete="new-password"
          required
          value={form.password}
          onChange={set('password')}
          error={errors.password}
        />
        <PasswordField
          label="Confirmar senha"
          autoComplete="new-password"
          required
          value={form.confirm}
          onChange={set('confirm')}
          error={errors.confirm}
        />
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <Button type="submit" busy={busy} className="mt-1 w-full py-3 text-base">
          Criar conta
        </Button>
      </form>
    </AuthLayout>
  );
}

export function ForgotPage() {
  const [email, setEmail] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = ForgotInput.safeParse({ email });
    setFieldError(parsed.success ? undefined : fieldErrors(parsed.error).email);
    if (!parsed.success) return;
    setBusy(true);
    setError(null);
    try {
      await api.forgot(parsed.data.email);
      setSent(true);
    } catch (err) {
      setError(apiMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="Recuperar senha"
      subtitle="Enviaremos um link para você criar uma nova senha."
      footer={
        <Link href="/login" className={linkCls}>
          Voltar para o login
        </Link>
      }
    >
      {sent ? (
        <FormMessage tone="success">
          Se este e-mail estiver cadastrado, você receberá um link em instantes. Ele vale por 30 minutos.
        </FormMessage>
      ) : (
        <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
          <Field
            label="E-mail"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            error={fieldError}
          />
          {error && <FormMessage tone="error">{error}</FormMessage>}
          <Button type="submit" busy={busy} className="mt-1 w-full py-3 text-base">
            Enviar link
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function ResetPage() {
  const { search } = useLocation();
  const token = search.get('token') ?? '';
  const tokenOk = TokenSchema.safeParse(token).success;
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = ResetInput.safeParse({ token, password });
    const errs: Errors = parsed.success ? {} : fieldErrors(parsed.error);
    if (confirm !== password) errs.confirm = 'As senhas não conferem.';
    setErrors(errs);
    if (!parsed.success || errs.confirm) return;
    setBusy(true);
    setError(null);
    try {
      await api.reset(parsed.data.token, parsed.data.password);
      navigate('/login?reset=1', { replace: true });
    } catch (err) {
      setError(apiMessage(err));
      setBusy(false);
    }
  };

  const footer = (
    <Link href="/forgot" className={linkCls}>
      Pedir um novo link
    </Link>
  );

  if (!tokenOk) {
    return (
      <AuthLayout title="Link inválido" footer={footer}>
        <FormMessage tone="error">Este link de redefinição é inválido ou está incompleto. Peça um novo.</FormMessage>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Nova senha" footer={footer}>
      <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
        <PasswordField
          label="Nova senha"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={errors.password}
        />
        <PasswordField
          label="Confirmar nova senha"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          error={errors.confirm}
        />
        {errors.token && <FormMessage tone="error">{errors.token}</FormMessage>}
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <Button type="submit" busy={busy} className="mt-1 w-full py-3 text-base">
          Salvar nova senha
        </Button>
      </form>
    </AuthLayout>
  );
}
