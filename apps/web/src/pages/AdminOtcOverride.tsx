import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  CANDLE_INTERVALS,
  CANDLE_INTERVAL_MS,
  candleBucket,
  OTC_OVERRIDE_MIN_LEAD_MS,
  OTC_OVERRIDE_MIN_TICKS,
  OTC_OVERRIDE_RAMP_DEFAULT_MS,
  OTC_OVERRIDE_RELEASE_MAX_MS,
  OTC_OVERRIDE_RELEASE_MIN_MS,
  OTC_OVERRIDE_SCHEDULE_HORIZON_MS,
  OTC_OVERRIDE_TICKS_STEP,
  type CandleInterval,
  type OverrideDirection,
  type OtcBoard,
  type OtcBoardCell,
  type OtcExposure,
  type OtcExposureBucket,
  type OtcOverrideAsset,
  type OtcOverrideView,
} from '@traderoom/shared';
import { AppShell } from '../components/AppShell';
import { Button, Card, cx, EmptyState, ErrorState, Field, FormMessage, LoadingState } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { useUser } from '../lib/auth';
import { serverClock } from '../lib/clock';
import { formatCountdown, formatMoney, formatPrice, formatSignedMoney, formatTime } from '../lib/format';
import {
  editedCandle,
  epochToLocalMinute,
  gridStep,
  localMinuteToEpoch,
  projectedCandle,
  phaseAt,
  PHASE_LABEL,
  priceScale,
  priceToY,
  rampPlan,
  requiredSpeed,
  roundTo,
  withLiveCandle,
  yToPrice,
  type Ohlc,
  type PriceScale,
} from '../lib/otc-override';
import { Link } from '../lib/router';
import { useQuote } from '../lib/session-data';

const CANDLES = 60;
/** Volta padrão (mercado e OTC): 45 s é suave o bastante para não dar talo no gráfico. */
const RELEASE_DEFAULT_SEC = 45;
const RELEASE_PRESETS_SEC = [15, 45, 90] as const;
const errMsg = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/** Server-clock "now", re-rendering every `ms`. */
function useServerNow(ms: number): number {
  const [now, setNow] = useState(() => serverClock.serverNow());
  useEffect(() => {
    const t = setInterval(() => setNow(serverClock.serverNow()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; assets: OtcOverrideAsset[] };

export function AdminOtcOverridePage() {
  const user = useUser();
  if (user.role !== 'admin') {
    return (
      <AppShell>
        <EmptyState title="Acesso restrito" hint="Esta área é só para administradores." className="h-96" />
      </AppShell>
    );
  }
  return (
    <AppShell>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="display-title text-3xl">Intervenção no preço OTC</h1>
        <Link href="/admin" className="text-sm text-muted hover:text-text">
          ← Voltar ao admin
        </Link>
      </div>
      <OverrideScreen />
    </AppShell>
  );
}

function OverrideScreen() {
  const ids = useId();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [override, setOverride] = useState<OtcOverrideView | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [assetId, setAssetId] = useState<number | null>(null);
  const [interval, setInterval_] = useState<CandleInterval>('1m');
  const [candles, setCandles] = useState<Ohlc[]>([]);
  const [candlesError, setCandlesError] = useState<string | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const [targetText, setTargetText] = useState('');
  const [nextCandle, setNextCandle] = useState(false);
  /** Tempo de volta ao preço real, em segundos. */
  const [releaseSec, setReleaseSec] = useState(RELEASE_DEFAULT_SEC);
  /** Aceita alvo fora da banda max_override_pct. */
  const [ignoreBand, setIgnoreBand] = useState(false);
  /** Market assets: set the current candle now, or book a future 1m candle. */
  const [mode, setMode] = useState<'now' | 'schedule'>('now');
  const [schedTime, setSchedTime] = useState('');
  const [direction, setDirection] = useState<OverrideDirection | null>(null);
  const [ticks, setTicks] = useState(OTC_OVERRIDE_MIN_TICKS);
  const [busy, setBusy] = useState<'apply' | 'release' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const now = useServerNow(250);

  // Override state: every second while one is active (phase changes fast), every 4 s otherwise.
  const refresh = useCallback(async () => {
    const r = await api.admin.otcOverride();
    setOverride(r.override);
    setPollError(null);
    return r;
  }, []);

  useEffect(() => {
    let cancelled = false;
    refresh().then(
      (r) => {
        if (cancelled) return;
        setLoad({ status: 'ready', assets: r.assets });
        setAssetId((cur) => cur ?? r.override?.assetId ?? r.assets[0]?.id ?? null);
      },
      (err: unknown) => !cancelled && setLoad({ status: 'error', message: errMsg(err, 'Erro ao carregar.') }),
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, refresh]);

  const active = override !== null;
  useEffect(() => {
    if (load.status !== 'ready') return;
    const t = setInterval(
      () => void refresh().catch((err: unknown) => setPollError(errMsg(err, 'Sem conexão com o servidor.'))),
      active ? 1000 : 4000,
    );
    return () => clearInterval(t);
  }, [load.status, active, refresh]);

  const assets = load.status === 'ready' ? load.assets : [];
  const asset = assets.find((a) => a.id === assetId) ?? null;
  const symbol = asset?.symbol ?? null;
  const decimals = asset?.decimals ?? 2;
  const market = asset?.kind === 'market';
  // Market assets: only the 1m close can be set.
  useEffect(() => {
    if (market) setInterval_('1m');
    else setMode('now');
  }, [market]);
  const quote = useQuote(symbol);
  const price = quote?.price ?? null;

  const stepMs = CANDLE_INTERVAL_MS[interval];
  const bucket = candleBucket(now, stepMs);

  // History: on asset/interval change, every 10 s, and when a new candle opens.
  useEffect(() => {
    if (!symbol) return;
    const ctrl = new AbortController();
    const fetchCandles = () =>
      api.candles(symbol, interval, CANDLES, ctrl.signal).then(
        (r) => {
          setCandles(r.candles);
          setCandlesError(null);
        },
        (err: unknown) => {
          if (!ctrl.signal.aborted) setCandlesError(errMsg(err, 'Erro ao carregar as velas.'));
        },
      );
    void fetchCandles();
    const t = setInterval(() => void fetchCandles(), 10_000);
    return () => {
      ctrl.abort();
      clearInterval(t);
    };
  }, [symbol, interval, bucket.openMs]);

  // A new asset starts from the default release.
  useEffect(() => {
    setReleaseSec(RELEASE_DEFAULT_SEC);
  }, [symbol]);

  // A new asset or interval starts a fresh edit.
  useEffect(() => {
    setTarget(null);
    setTargetText('');
    setIgnoreBand(false);
    setActionError(null);
  }, [symbol, interval]);

  const leadMs = bucket.closeMs - now;
  const tooLate = leadMs < OTC_OVERRIDE_MIN_LEAD_MS;
  // The checkbox only exists while it is too late; when a new candle opens it goes away and resets.
  useEffect(() => {
    if (!tooLate) setNextCandle(false);
  }, [tooLate]);
  const useNext = tooLate && nextCandle;
  const closeMs = useNext ? bucket.closeMs + stepMs : bucket.closeMs;
  // The server ramps over the rest of the candle (up to 60 s), market and OTC alike.
  const plan = rampPlan(now, closeMs, 60_000);

  const releaseMs = Math.round(releaseSec * 1000);
  const releaseOk =
    Number.isFinite(releaseSec) && releaseMs >= OTC_OVERRIDE_RELEASE_MIN_MS && releaseMs <= OTC_OVERRIDE_RELEASE_MAX_MS;

  const scheduling = market && mode === 'schedule';
  // The time is read in the browser's zone and sent as an absolute epoch.
  const atMs = scheduling ? localMinuteToEpoch(schedTime, now) : null;
  const schedError =
    !scheduling || schedTime === ''
      ? null
      : atMs === null
        ? 'Horário inválido.'
        : atMs <= now + OTC_OVERRIDE_MIN_LEAD_MS
          ? `O minuto tem que começar daqui a mais de ${OTC_OVERRIDE_MIN_LEAD_MS / 1000} s.`
          : atMs > now + OTC_OVERRIDE_SCHEDULE_HORIZON_MS
            ? `Só dá para agendar até ${OTC_OVERRIDE_SCHEDULE_HORIZON_MS / 60_000} min à frente.`
            : null;
  const ticksOk = Number.isInteger(ticks) && ticks >= OTC_OVERRIDE_MIN_TICKS && ticks % OTC_OVERRIDE_TICKS_STEP === 0;
  const startSchedule = () => {
    setMode('schedule');
    // Default: the minute after next, so there is time to choose.
    if (schedTime === '') setSchedTime(epochToLocalMinute(candleBucket(now, 60_000).closeMs + 60_000));
    setActionError(null);
  };

  const activeHere = override !== null && override.assetId === assetId;
  const canEdit = !active && price !== null && !scheduling;
  const live = useMemo(() => withLiveCandle(candles, price, bucket.openMs, CANDLES), [candles, price, bucket.openMs]);
  const distancePct = target !== null && price ? ((target - price) / price) * 100 : null;
  const maxPct = market ? (asset?.maxOverridePct ?? null) : null;
  const overLimit = maxPct !== null && distancePct !== null && Math.abs(distancePct) > maxPct;
  const bandBlocked = overLimit && !ignoreBand;
  const speed = target !== null && price ? requiredSpeed(price, target, plan.rampMs) : null;

  const setTargetPrice = (p: number) => {
    const r = roundTo(p, decimals);
    if (!(r > 0)) return;
    setTarget(r);
    setTargetText(r.toFixed(decimals));
    setActionError(null);
  };

  const onTargetText = (v: string) => {
    setTargetText(v);
    const n = Number(v.trim().replace(',', '.'));
    setTarget(v.trim() !== '' && Number.isFinite(n) && n > 0 ? roundTo(n, decimals) : null);
  };

  const applySchedule = async () => {
    if (!asset || atMs === null || direction === null || !ticksOk || !releaseOk) return;
    setBusy('apply');
    setActionError(null);
    try {
      const v = await api.admin.applyOtcOverride({
        assetId: asset.id,
        interval: '1m',
        rampMs: OTC_OVERRIDE_RAMP_DEFAULT_MS,
        releaseMs,
        ignoreBand,
        nextCandle: false,
        schedule: { atMs, direction, ticks },
      });
      setOverride(v);
      setNotice(
        `Agendado: ${v.symbol} às ${epochToLocalMinute(v.candleOpenMs)}, vela ${direction === 'up' ? 'verde' : 'vermelha'} de ${ticks} ticks.`,
      );
    } catch (err) {
      setActionError(errMsg(err, 'Não foi possível agendar.'));
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    if (scheduling) return applySchedule();
    if (!asset || target === null || !releaseOk) return;
    setBusy('apply');
    setActionError(null);
    try {
      const v = await api.admin.applyOtcOverride({
        assetId: asset.id,
        interval,
        targetPrice: target,
        rampMs: OTC_OVERRIDE_RAMP_DEFAULT_MS,
        releaseMs,
        ignoreBand,
        nextCandle: useNext,
      });
      setOverride(v);
      setNotice(`Override aplicado: ${v.symbol} fecha em ${v.targetPrice === null ? '—' : formatPrice(v.targetPrice, v.decimals)}.`);
    } catch (err) {
      setActionError(errMsg(err, 'Não foi possível aplicar.'));
    } finally {
      setBusy(null);
    }
  };

  const release = async () => {
    setBusy('release');
    setActionError(null);
    try {
      await api.admin.releaseOtcOverride();
      setOverride(null);
      setTarget(null);
      setTargetText('');
      setNotice('Override solto; o preço segue o caminho natural.');
      void refresh().catch(() => {});
    } catch (err) {
      setActionError(errMsg(err, 'Não foi possível soltar.'));
    } finally {
      setBusy(null);
    }
  };

  if (load.status === 'loading') return <LoadingState label="Carregando…" />;
  if (load.status === 'error') {
    return (
      <Card>
        <ErrorState
          message={load.message}
          onRetry={() => {
            setLoad({ status: 'loading' });
            setAttempt((n) => n + 1);
          }}
        />
      </Card>
    );
  }
  if (assets.length === 0) {
    return (
      <Card>
        <EmptyState title="Nenhum ativo OTC habilitado" hint="Habilite um ativo OTC na aba Ativos do admin." />
      </Card>
    );
  }

  const fmt = (p: number | null) => (p === null ? '—' : formatPrice(p, decimals));
  const applyBlocked = scheduling
    ? active || price === null || atMs === null || schedError !== null || direction === null || !ticksOk || !releaseOk
    : active || target === null || price === null || (tooLate && !nextCandle) || target === price || bandBlocked || !releaseOk;

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="sr-only">
        {notice}
      </div>

      <OpenBetsBoard selectedId={assetId} pickable={new Set(assets.map((a) => a.id))} onPick={setAssetId} />

      <Card className="flex flex-wrap items-end gap-4 p-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${ids}-asset`} className="text-sm font-medium">
            Ativo
          </label>
          <select
            id={`${ids}-asset`}
            value={assetId ?? ''}
            onChange={(e) => setAssetId(Number(e.target.value))}
            className="rounded-control border border-border bg-field px-3 py-2 text-sm text-text focus:border-brand"
          >
            {assets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display} ({a.symbol}){a.kind === 'market' ? ' · mercado' : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${ids}-interval`} className="text-sm font-medium">
            Intervalo
          </label>
          <select
            id={`${ids}-interval`}
            value={interval}
            onChange={(e) => setInterval_(e.target.value as CandleInterval)}
            disabled={market}
            title={market ? 'Ativos de mercado: só o candle de 1m.' : undefined}
            className="rounded-control border border-border bg-field px-3 py-2 text-sm text-text focus:border-brand disabled:opacity-60"
          >
            {(market ? (['1m'] as const) : CANDLE_INTERVALS).map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </div>
        <dl className="grid w-full sm:ml-auto sm:w-auto grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
          <dt className="text-muted">Preço atual</dt>
          <dd className="font-mono tabular-nums sm:col-span-2" data-testid="otc-price">
            {fmt(price)}
            {quote?.stale && <span className="ml-2 text-warn">sem cotação recente</span>}
          </dd>
          <dt className="text-muted">Fecha em</dt>
          <dd className={cx('font-mono tabular-nums sm:col-span-2', tooLate && 'text-warn')} data-testid="otc-countdown">
            {formatCountdown(leadMs)}
          </dd>
        </dl>
      </Card>

      {asset && (
        <ExposurePanel
          assetId={asset.id}
          closeMs={activeHere ? override.candleCloseMs : closeMs}
          price={activeHere ? override.targetPrice : (target ?? price)}
          priceLabel={activeHere || target !== null ? 'no alvo' : 'no preço atual'}
          decimals={decimals}
        />
      )}

      <Card className="p-2">
        <OverrideChart
          candles={live}
          decimals={decimals}
          price={price}
          editTarget={!active && !scheduling ? target : null}
          activeTarget={activeHere ? override.targetPrice : null}
          canEdit={canEdit}
          onTarget={setTargetPrice}
        />
        {candlesError && <p className="px-2 pt-2 text-sm text-down">{candlesError}</p>}
        <p className="px-2 pt-2 text-xs text-muted">
          {active
            ? 'Com override ativo o gráfico mostra o preço real; a linha amarela é o alvo.'
            : 'Arraste o corpo ou o pavio da última vela (ou use as setas com o gráfico em foco) para escolher onde ela fecha.'}
        </p>
      </Card>

      {override ? (
        <ActivePanel override={override} now={now} onRelease={release} busy={busy === 'release'} />
      ) : (
        <Card className="flex flex-col gap-4 p-4">
          {market && (
            <div role="radiogroup" aria-label="Quando" className="flex gap-1 self-start rounded-control border border-border p-1 text-sm">
              {(
                [
                  ['now', 'Agora'],
                  ['schedule', 'Agendar'],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  onClick={() => (m === 'schedule' ? startSchedule() : setMode('now'))}
                  className={cx(
                    'rounded-control px-3 py-1',
                    mode === m ? 'bg-brand/15 font-medium text-brand' : 'text-muted hover:text-text',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {scheduling ? (
            <ScheduleForm
              ids={ids}
              time={schedTime}
              onTime={(v) => {
                setSchedTime(v);
                setActionError(null);
              }}
              atMs={atMs}
              timeError={schedError}
              direction={direction}
              onDirection={setDirection}
              ticks={ticks}
              onTicks={setTicks}
              ticksOk={ticksOk}
              price={price}
              decimals={decimals}
              maxPct={maxPct}
              ignoreBand={ignoreBand}
            />
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-end gap-4">
                <Field
                  label="Preço alvo"
                  inputMode="decimal"
                  value={targetText}
                  onChange={(e) => onTargetText(e.target.value)}
                  placeholder={price === null ? '' : fmt(price)}
                  className="w-full sm:w-48"
                />
                <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted">Distância</dt>
                  <dd
                    className={cx('font-mono tabular-nums', distancePct !== null && (distancePct >= 0 ? 'text-up' : 'text-down'))}
                    data-testid="otc-distance"
                  >
                    {distancePct === null ? '—' : `${distancePct >= 0 ? '+' : ''}${distancePct.toFixed(3).replace('.', ',')}%`}
                  </dd>
                  {maxPct !== null && (
                    <>
                      <dt className="text-muted">Limite do ativo</dt>
                      <dd className={cx('font-mono tabular-nums', overLimit && !ignoreBand && 'text-down')} data-testid="otc-max-pct">
                        ±{maxPct.toFixed(3).replace('.', ',')}%{overLimit ? (ignoreBand ? ' (ignorado)' : ' (acima do limite)') : ''}
                      </dd>
                    </>
                  )}
                  <dt className="text-muted">Velocidade necessária</dt>
                  <dd className="font-mono tabular-nums" data-testid="otc-speed">
                    {speed === null
                      ? '—'
                      : `${speed.pricePerSec >= 0 ? '+' : ''}${formatPrice(speed.pricePerSec, decimals)}/s (${speed.pctPerSec.toFixed(4).replace('.', ',')}%/s) em ${(plan.rampMs / 1000).toFixed(1).replace('.', ',')} s de rampa`}
                  </dd>
                </dl>
              </div>
              {tooLate && (
                <div className="flex flex-col gap-2">
                  <FormMessage tone="info">
                    Faltam menos de {OTC_OVERRIDE_MIN_LEAD_MS / 1000} s para o fechamento desta vela: não dá tempo de levar o preço ao alvo.
                  </FormMessage>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={nextCandle}
                      onChange={(e) => setNextCandle(e.target.checked)}
                      className="size-4 accent-brand"
                    />
                    Aplicar no próximo candle
                  </label>
                </div>
              )}
            </div>
          )}
          {maxPct !== null && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={ignoreBand}
                onChange={(e) => setIgnoreBand(e.target.checked)}
                className="size-4 accent-brand"
                data-testid="otc-ignore-band"
              />
              {scheduling ? 'Ignorar o limite do ativo (não encolher o corpo)' : 'Ignorar o limite do ativo (alvo livre)'}
            </label>
          )}
          <ReleaseField ids={ids} value={releaseSec} onChange={setReleaseSec} ok={releaseOk} />
          {actionError && <FormMessage tone="error">{actionError}</FormMessage>}
          <div className="flex gap-2">
            <Button onClick={() => void apply()} busy={busy === 'apply'} disabled={applyBlocked}>
              {scheduling ? 'Agendar' : 'Aplicar'}
            </Button>
            {!scheduling && target !== null && (
              <Button variant="ghost" onClick={() => onTargetText('')}>
                Limpar alvo
              </Button>
            )}
          </div>
        </Card>
      )}
      {active && actionError && <FormMessage tone="error">{actionError}</FormMessage>}
      {pollError && <FormMessage tone="error">{pollError}</FormMessage>}
    </div>
  );
}

const EXPOSURE_POLL_MS = 2000;

/**
 * Open bets on the asset right now (real accounts): the candle being edited and everything open,
 * split by direction, plus what the house makes if those orders settle at the target/current price.
 */
function ExposurePanel({
  assetId,
  closeMs,
  price,
  priceLabel,
  decimals,
}: {
  assetId: number;
  closeMs: number;
  price: number | null;
  priceLabel: string;
  decimals: number;
}) {
  const [data, setData] = useState<OtcExposure | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The price moves every tick; the poll reads the latest without restarting.
  const priceRef = useRef(price);
  priceRef.current = price;

  useEffect(() => {
    setData(null);
    const ctrl = new AbortController();
    const load = () => {
      const p = priceRef.current;
      api.admin.otcExposure({ assetId, closeMs, price: p === null ? undefined : p }, ctrl.signal).then(
        (r) => {
          setData(r);
          setError(null);
        },
        (err: unknown) => {
          if (!ctrl.signal.aborted) setError(errMsg(err, 'Erro ao carregar o volume.'));
        },
      );
    };
    load();
    const t = setInterval(load, EXPOSURE_POLL_MS);
    return () => {
      ctrl.abort();
      clearInterval(t);
    };
  }, [assetId, closeMs]);

  const house = data?.houseAtPriceCents ?? null;
  return (
    <Card className="flex flex-col gap-3 p-4" data-testid="otc-exposure">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Volume apostado agora</h2>
        <span className="text-xs text-muted">Contas reais · atualiza a cada {EXPOSURE_POLL_MS / 1000} s</span>
      </div>
      {data === null ? (
        error ? (
          <p className="text-sm text-down">{error}</p>
        ) : (
          <p className="text-sm text-muted">Carregando…</p>
        )
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {data.closing && <ExposureRow title={`Fecham nesta vela (até ${formatTime(closeMs)})`} b={data.closing} testId="otc-exposure-closing" />}
            <ExposureRow title="Total em aberto no ativo" b={data.open} testId="otc-exposure-open" />
          </div>
          {house !== null && price !== null && (
            <p className="text-sm" data-testid="otc-exposure-house">
              <span className="text-muted">
                Se fechar em {formatPrice(price, decimals)} ({priceLabel}), resultado da casa nas ordens desta vela:{' '}
              </span>
              <span className={cx('font-mono font-semibold tabular-nums', house > 0 ? 'text-up' : house < 0 ? 'text-down' : '')}>
                {formatSignedMoney(house)}
              </span>
            </p>
          )}
          {error && <p className="text-xs text-warn">{error}</p>}
        </>
      )}
    </Card>
  );
}

/** Durations always shown as columns, even with no money in them. */
const BOARD_DURATIONS_SEC = [60, 300, 900];
const durationLabel = (sec: number) => (sec % 60 === 0 ? `M${sec / 60}` : `${sec}s`);

/**
 * Where the real money is open right now: every asset with open orders, split by order duration
 * (M1, M5, M15…), most money first. Clicking a row opens that asset below.
 */
function OpenBetsBoard({ selectedId, pickable, onPick }: { selectedId: number | null; pickable: ReadonlySet<number>; onPick(id: number): void }) {
  const [data, setData] = useState<OtcBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useServerNow(1000);

  useEffect(() => {
    const ctrl = new AbortController();
    const load = () =>
      api.admin.otcBoard(ctrl.signal).then(
        (r) => {
          setData(r);
          setError(null);
        },
        (err: unknown) => {
          if (!ctrl.signal.aborted) setError(errMsg(err, 'Erro ao carregar as ordens abertas.'));
        },
      );
    void load();
    const t = setInterval(() => void load(), EXPOSURE_POLL_MS);
    return () => {
      ctrl.abort();
      clearInterval(t);
    };
  }, []);

  const durations = useMemo(() => {
    const all = new Set(BOARD_DURATIONS_SEC);
    for (const a of data?.assets ?? []) for (const c of a.cells) all.add(c.durationSec);
    return [...all].sort((x, y) => x - y);
  }, [data]);

  return (
    <Card className="flex flex-col gap-3 p-4" data-testid="otc-board">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Onde o dinheiro está agora</h2>
        <span className="text-xs text-muted">
          {data && data.assets.length > 0 && (
            <>
              <span className="font-mono font-semibold text-text tabular-nums">{formatMoney(data.stakeCents)}</span> em aberto ·{' '}
              {data.traders} {data.traders === 1 ? 'cliente' : 'clientes'} ·{' '}
            </>
          )}
          Contas reais · atualiza a cada {EXPOSURE_POLL_MS / 1000} s
        </span>
      </div>
      {data === null ? (
        error ? (
          <p className="text-sm text-down">{error}</p>
        ) : (
          <p className="text-sm text-muted">Carregando…</p>
        )
      ) : data.assets.length === 0 ? (
        <p className="text-sm text-muted" data-testid="otc-board-empty">
          Nenhuma ordem aberta em conta real agora.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-sm">
            <caption className="sr-only">Ordens abertas por ativo e tempo de expiração</caption>
            <thead>
              <tr className="text-left text-xs text-muted">
                <th scope="col" className="py-1.5 pr-3 font-medium">
                  Ativo
                </th>
                {durations.map((d) => (
                  <th key={d} scope="col" className="px-2 py-1.5 font-medium">
                    {durationLabel(d)}
                  </th>
                ))}
                <th scope="col" className="py-1.5 pl-2 text-right font-medium">
                  Total
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.assets.map((a) => {
                const canPick = pickable.has(a.assetId);
                const selected = a.assetId === selectedId;
                return (
                  <tr
                    key={a.assetId}
                    data-testid={`otc-board-${a.symbol}`}
                    className={cx('align-top', canPick && 'cursor-pointer hover:bg-field', selected && 'bg-field')}
                    onClick={canPick ? () => onPick(a.assetId) : undefined}
                  >
                    <th scope="row" className="py-2 pr-3 text-left font-medium">
                      {canPick ? (
                        <button type="button" className="text-left hover:text-brand" aria-pressed={selected} onClick={() => onPick(a.assetId)}>
                          {a.display}
                        </button>
                      ) : (
                        a.display
                      )}
                      <span className="block text-xs font-normal text-muted">
                        {a.traders} {a.traders === 1 ? 'cliente' : 'clientes'}
                        {a.kind === 'market' ? ' · mercado' : ''}
                      </span>
                    </th>
                    {durations.map((d) => (
                      <td key={d} className="px-2 py-2">
                        <BoardCell c={a.cells.find((c) => c.durationSec === d) ?? null} now={now} />
                      </td>
                    ))}
                    <td className="py-2 pl-2 text-right font-mono font-semibold tabular-nums">{formatMoney(a.stakeCents)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data !== null && error && <p className="text-xs text-warn">{error}</p>}
    </Card>
  );
}

function BoardCell({ c, now }: { c: OtcBoardCell | null; now: number }) {
  if (!c) return <span className="text-muted">—</span>;
  const total = c.call.stakeCents + c.put.stakeCents;
  const callPct = total > 0 ? (c.call.stakeCents / total) * 100 : 50;
  return (
    <div className="flex min-w-[8.5rem] flex-col gap-1">
      <span className="font-mono font-semibold tabular-nums">{formatMoney(total)}</span>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-border" aria-hidden>
        <div className="bg-up" style={{ width: `${callPct}%` }} />
        <div className="bg-down" style={{ width: `${100 - callPct}%` }} />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 font-mono text-xs tabular-nums">
        <dt className="text-up">↑ Compra</dt>
        <dd className="text-right" title={`${c.call.orders} ${c.call.orders === 1 ? 'ordem' : 'ordens'}`}>
          {formatMoney(c.call.stakeCents)}
        </dd>
        <dt className="text-down">↓ Venda</dt>
        <dd className="text-right" title={`${c.put.orders} ${c.put.orders === 1 ? 'ordem' : 'ordens'}`}>
          {formatMoney(c.put.stakeCents)}
        </dd>
      </dl>
      <span className="text-xs text-muted">
        {c.traders} {c.traders === 1 ? 'cliente' : 'clientes'} · fecha em {formatCountdown(Math.max(0, c.nextCloseMs - now))}
      </span>
    </div>
  );
}

function ExposureRow({ title, b, testId }: { title: string; b: OtcExposureBucket; testId: string }) {
  const total = b.call.stakeCents + b.put.stakeCents;
  const callPct = total > 0 ? (b.call.stakeCents / total) * 100 : 50;
  return (
    <div className="flex flex-col gap-2 rounded-control border border-border p-3" data-testid={testId}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted">{title}</span>
        <span className="font-mono text-sm font-semibold tabular-nums">{formatMoney(total)}</span>
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-border" aria-hidden>
        {total > 0 && (
          <>
            <div className="bg-up" style={{ width: `${callPct}%` }} />
            <div className="bg-down" style={{ width: `${100 - callPct}%` }} />
          </>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
        <dt className="text-up">Compra (alta)</dt>
        <dd className="text-right font-mono tabular-nums">
          {formatMoney(b.call.stakeCents)} · {b.call.orders} {b.call.orders === 1 ? 'ordem' : 'ordens'}
        </dd>
        <dt className="text-down">Venda (baixa)</dt>
        <dd className="text-right font-mono tabular-nums">
          {formatMoney(b.put.stakeCents)} · {b.put.orders} {b.put.orders === 1 ? 'ordem' : 'ordens'}
        </dd>
        <dt className="text-muted">Clientes</dt>
        <dd className="text-right font-mono tabular-nums">{b.traders}</dd>
      </dl>
    </div>
  );
}

/** Tempo de volta ao preço real: presets + valor livre em segundos. */
function ReleaseField({
  ids,
  value,
  onChange,
  ok,
}: {
  ids: string;
  value: number;
  onChange(v: number): void;
  ok: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${ids}-release`} className="text-sm font-medium">
        Volta ao preço real
      </label>
      <div className="flex flex-wrap items-center gap-1">
        {RELEASE_PRESETS_SEC.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onChange(s)}
            className={cx(
              'rounded-control border px-2.5 py-1 text-xs',
              value === s ? 'border-brand text-brand' : 'border-border text-muted hover:text-text',
            )}
          >
            {s} s
          </button>
        ))}
        <input
          id={`${ids}-release`}
          type="number"
          inputMode="decimal"
          min={OTC_OVERRIDE_RELEASE_MIN_MS / 1000}
          max={OTC_OVERRIDE_RELEASE_MAX_MS / 1000}
          step={0.5}
          value={Number.isFinite(value) ? value : ''}
          onChange={(e) => onChange(Number(e.target.value))}
          className="w-24 rounded-control border border-border bg-field px-3 py-2 text-center font-mono text-sm tabular-nums text-text focus:border-brand"
          data-testid="otc-release"
        />
        <span className="text-sm text-muted">s</span>
      </div>
      <span className={cx('max-w-96 text-xs', ok ? 'text-muted' : 'text-down')}>
        Depois do fechamento o preço volta ao real de forma amortecida, nesse tempo. Enquanto a volta corre, o slot fica
        ocupado: não dá para aplicar outro override nem liberar sem cortar a descida.
      </span>
    </div>
  );
}

function ActivePanel({ override: o, now, onRelease, busy }: { override: OtcOverrideView; now: number; onRelease(): void; busy: boolean }) {
  const phase = phaseAt(now, o);
  const remaining = o.candleCloseMs - now;
  const fmt = (p: number | null) => (p === null ? '—' : formatPrice(p, o.decimals));
  return (
    <Card className="flex flex-wrap items-center gap-6 p-4" data-testid="otc-active">
      <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted">Ativo</dt>
        <dd>
          {o.display} ({o.symbol}), {o.intervalSec / 60 >= 60 ? `${o.intervalSec / 3600}h` : `${o.intervalSec / 60}m`}
        </dd>
        <dt className="text-muted">Fase</dt>
        <dd className={cx('font-medium', phase === 'hold' ? 'text-warn' : 'text-text')} data-testid="otc-phase">
          {PHASE_LABEL[phase]}
        </dd>
        <dt className="text-muted">{remaining >= 0 ? 'Fecha em' : 'Fechou há'}</dt>
        <dd className="font-mono tabular-nums">
          {formatCountdown(Math.abs(remaining))}
          {phase === 'waiting' && <span className="ml-2 text-muted">rampa em {formatCountdown(o.rampStartMs - now)}</span>}
        </dd>
        {phase === 'release' && (
          <>
            <dt className="text-muted">Volta ao real</dt>
            <dd className="font-mono tabular-nums" data-testid="otc-release-left">
              {formatCountdown(Math.max(0, o.releaseEndMs - now))}
            </dd>
          </>
        )}
        {o.schedule && (
          <>
            <dt className="text-muted">Agendado</dt>
            <dd data-testid="otc-schedule">
              {epochToLocalMinute(o.candleOpenMs)}, vela{' '}
              <span className={o.schedule.direction === 'up' ? 'text-up' : 'text-down'}>
                {o.schedule.direction === 'up' ? 'verde' : 'vermelha'}
              </span>{' '}
              de {o.schedule.ticks} ticks
            </dd>
          </>
        )}
        <dt className="text-muted">Alvo</dt>
        <dd className="font-mono tabular-nums">
          {o.targetPrice === null && o.schedule ? 'definido na abertura da vela' : fmt(o.targetPrice)}
        </dd>
        <dt className="text-muted">Preço base / atual</dt>
        <dd className="font-mono tabular-nums">
          {fmt(o.basePrice)} / {fmt(o.currentPrice)}
        </dd>
      </dl>
      <Button variant="secondary" className="ml-auto" onClick={onRelease} busy={busy}>
        {o.schedule && phase === 'waiting' ? 'Cancelar agendamento' : 'Soltar override'}
      </Button>
    </Card>
  );
}

interface ScheduleFormProps {
  ids: string;
  /** "HH:MM" in the browser's time zone. */
  time: string;
  onTime(v: string): void;
  atMs: number | null;
  timeError: string | null;
  direction: OverrideDirection | null;
  onDirection(d: OverrideDirection): void;
  ticks: number;
  onTicks(n: number): void;
  ticksOk: boolean;
  price: number | null;
  decimals: number;
  maxPct: number | null;
  ignoreBand: boolean;
}

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function ScheduleForm(p: ScheduleFormProps) {
  const step = (d: number) =>
    p.onTicks(Math.max(OTC_OVERRIDE_MIN_TICKS, Math.round(p.ticks / OTC_OVERRIDE_TICKS_STEP) * OTC_OVERRIDE_TICKS_STEP + d));
  return (
    <div className="flex flex-wrap items-start gap-6">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${p.ids}-at`} className="text-sm font-medium">
            Minuto (1m)
          </label>
          <input
            id={`${p.ids}-at`}
            type="time"
            step={60}
            value={p.time}
            onChange={(e) => p.onTime(e.target.value)}
            className="w-36 rounded-control border border-border bg-field px-3 py-2 text-sm text-text focus:border-brand"
          />
          <span className="text-xs text-muted">
            Horário de {TIME_ZONE}
            {p.atMs !== null && ` · ${new Date(p.atMs).toLocaleDateString('pt-BR')}`}
          </span>
          {p.timeError && <span className="text-sm text-down">{p.timeError}</span>}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Cor da vela</span>
          <div role="radiogroup" aria-label="Cor da vela" className="flex gap-2">
            {(
              [
                ['up', 'Verde', 'border-up text-up bg-up/15'],
                ['down', 'Vermelha', 'border-down text-down bg-down/15'],
              ] as const
            ).map(([d, label, on]) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={p.direction === d}
                onClick={() => p.onDirection(d)}
                className={cx(
                  'rounded-control border px-4 py-2 text-sm font-medium',
                  p.direction === d ? on : 'border-border text-muted hover:text-text',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${p.ids}-ticks`} className="text-sm font-medium">
            Corpo (ticks)
          </label>
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              aria-label="Menos 5 ticks"
              onClick={() => step(-OTC_OVERRIDE_TICKS_STEP)}
              disabled={p.ticks <= OTC_OVERRIDE_MIN_TICKS}
            >
              −
            </Button>
            <input
              id={`${p.ids}-ticks`}
              type="number"
              inputMode="numeric"
              min={OTC_OVERRIDE_MIN_TICKS}
              step={OTC_OVERRIDE_TICKS_STEP}
              value={Number.isFinite(p.ticks) ? p.ticks : ''}
              onChange={(e) => p.onTicks(Number(e.target.value))}
              className="w-20 rounded-control border border-border bg-field px-3 py-2 text-center font-mono text-sm tabular-nums text-text focus:border-brand"
            />
            <Button variant="secondary" aria-label="Mais 5 ticks" onClick={() => step(OTC_OVERRIDE_TICKS_STEP)}>
              +
            </Button>
          </div>
          <span className={cx('text-xs', p.ticksOk ? 'text-muted' : 'text-down')}>
            Mínimo {OTC_OVERRIDE_MIN_TICKS}, em múltiplos de {OTC_OVERRIDE_TICKS_STEP}. 1 tick ={' '}
            {formatPrice(10 ** -p.decimals, p.decimals)}.
          </span>
        </div>
      </div>
      <ProjectedCandle
        price={p.price}
        direction={p.direction}
        ticks={p.ticksOk ? p.ticks : null}
        decimals={p.decimals}
        maxPct={p.maxPct}
        ignoreBand={p.ignoreBand}
      />
    </div>
  );
}

/** Preview: the booked candle as it would close if it opened at the current price. */
function ProjectedCandle({
  price,
  direction,
  ticks,
  decimals,
  maxPct,
  ignoreBand,
}: {
  price: number | null;
  direction: OverrideDirection | null;
  ticks: number | null;
  decimals: number;
  maxPct: number | null;
  ignoreBand: boolean;
}) {
  if (price === null || direction === null || ticks === null) {
    return (
      <div className="flex h-40 w-56 items-center justify-center rounded-control border border-dashed border-border px-4 text-center text-sm text-muted">
        Escolha a cor e o corpo para ver a vela projetada.
      </div>
    );
  }
  const k = projectedCandle(price, direction, ticks, decimals);
  const over = maxPct !== null && k.offsetPct > maxPct && !ignoreBand;
  const up = direction === 'up';
  const H = 140;
  const top = 26;
  const bottom = H - 26;
  const color = up ? 'var(--color-up)' : 'var(--color-down)';
  const fmt = (n: number) => formatPrice(n, decimals);
  return (
    <figure className="flex items-center gap-3" data-testid="otc-projected">
      <svg width={48} height={H} role="img" aria-label={`Vela ${up ? 'verde' : 'vermelha'} de ${fmt(k.o)} a ${fmt(k.c)}`}>
        <line x1={24} x2={24} y1={top - 12} y2={bottom + 12} stroke={color} strokeWidth={1.5} />
        <rect x={12} y={top} width={24} height={bottom - top} fill={color} rx={2} />
      </svg>
      <figcaption className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-sm">
        <span className="text-muted">Abre</span>
        <span className="font-mono tabular-nums">{fmt(k.o)}</span>
        <span className="text-muted">Fecha</span>
        <span className="font-mono tabular-nums">{fmt(k.c)}</span>
        <span className="text-muted">Corpo</span>
        <span className="font-mono tabular-nums">
          {up ? '+' : '−'}
          {fmt(Math.abs(k.c - k.o))} ({k.offsetPct.toFixed(3).replace('.', ',')}%)
        </span>
        <span className="col-span-2 max-w-64 text-xs text-muted">
          Projeção com a abertura no preço de agora; o alvo sai da abertura da vela.
        </span>
        {over && maxPct !== null && (
          <span className="col-span-2 max-w-64 text-xs text-warn" data-testid="otc-projected-over">
            Acima do limite do ativo (±{maxPct.toFixed(3).replace('.', ',')}%): o corpo será reduzido no início da vela.
          </span>
        )}
      </figcaption>
    </figure>
  );
}

// ---- Chart ----

const AXIS_W = 76;
const PAD_T = 12;
const PAD_B = 22;
const HEIGHT = 380;

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

interface ChartProps {
  candles: Ohlc[];
  decimals: number;
  price: number | null;
  /** Target being edited: the last candle is drawn as it would close. */
  editTarget: number | null;
  /** Target of the override already running on this asset. */
  activeTarget: number | null;
  canEdit: boolean;
  onTarget(p: number): void;
}

function OverrideChart({ candles, decimals, price, editTarget, activeTarget, canEdit, onTarget }: ChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);
  /** Scale frozen while dragging, so the axis does not move under the pointer. */
  const frozen = useRef<PriceScale | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setWidth(Math.max(240, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const shown = useMemo(() => {
    const last = candles.at(-1);
    if (!last || editTarget === null) return candles;
    return [...candles.slice(0, -1), editedCandle(last, editTarget)];
  }, [candles, editTarget]);

  const scale = frozen.current ?? priceScale(shown, [price, editTarget, activeTarget]);
  const plotW = width - AXIS_W;
  const plotH = HEIGHT - PAD_T - PAD_B;
  const slot = plotW / CANDLES;
  const xOf = (i: number) => (CANDLES - shown.length + i + 0.5) * slot;
  const y = (p: number) => (scale ? priceToY(scale, PAD_T, plotH, p) : 0);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(HEIGHT * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const c = {
      bg: cssVar('--color-surface', '#000'),
      grid: cssVar('--color-border', '#2a2c32'),
      text: cssVar('--color-muted', '#89898d'),
      up: cssVar('--color-up', '#4fa65b'),
      down: cssVar('--color-down', '#ef6049'),
      brand: cssVar('--color-brand', '#00d8e8'),
      warn: cssVar('--color-warn', '#f5a524'),
    };
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, width, HEIGHT);
    if (!scale) {
      ctx.fillStyle = c.text;
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Aguardando cotação…', 16, HEIGHT / 2);
      return;
    }

    // Grid and price axis.
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    const step = gridStep(scale);
    for (let p = Math.ceil(scale.min / step) * step; p <= scale.max; p += step) {
      const gy = Math.round(y(p)) + 0.5;
      ctx.strokeStyle = c.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(plotW, gy);
      ctx.stroke();
      ctx.fillStyle = c.text;
      ctx.fillText(formatPrice(p, decimals), plotW + 6, gy);
    }
    ctx.strokeStyle = c.grid;
    ctx.beginPath();
    ctx.moveTo(plotW + 0.5, PAD_T);
    ctx.lineTo(plotW + 0.5, HEIGHT - PAD_B);
    ctx.stroke();

    // Time labels every 10 candles.
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = c.text;
    shown.forEach((k, i) => {
      if (i % 10 !== 0) return;
      const label = new Date(k.t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      ctx.fillText(label, Math.max(0, xOf(i) - 14), HEIGHT - 6);
    });

    // Candles.
    const bodyW = Math.max(1, Math.floor(slot * 0.62));
    shown.forEach((k, i) => {
      const x = Math.round(xOf(i)) + 0.5;
      const isEdit = editTarget !== null && i === shown.length - 1;
      const color = k.c >= k.o ? c.up : c.down;
      ctx.globalAlpha = isEdit ? 0.55 : 1;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y(k.h));
      ctx.lineTo(x, y(k.l));
      ctx.stroke();
      const top = y(Math.max(k.o, k.c));
      const h = Math.max(1, y(Math.min(k.o, k.c)) - top);
      ctx.fillRect(x - bodyW / 2, top, bodyW, h);
      ctx.globalAlpha = 1;
      if (isEdit) {
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = c.brand;
        ctx.strokeRect(x - bodyW / 2 - 2, top - 2, bodyW + 4, h + 4);
        ctx.setLineDash([]);
      }
    });

    const hLine = (p: number, color: string, dash: number[], label: string) => {
      const ly = Math.round(y(p)) + 0.5;
      ctx.strokeStyle = color;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(0, ly);
      ctx.lineTo(plotW, ly);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillRect(plotW + 1, ly - 9, AXIS_W - 1, 18);
      ctx.fillStyle = c.bg;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, plotW + 5, ly);
    };
    if (price !== null) hLine(price, c.text, [2, 3], formatPrice(price, decimals));
    if (activeTarget !== null) hLine(activeTarget, c.warn, [], formatPrice(activeTarget, decimals));
    if (editTarget !== null) hLine(editTarget, c.brand, [6, 4], formatPrice(editTarget, decimals));
  });

  /** Last candle's column, or the target line: what can be grabbed. */
  const hits = (px: number, py: number): boolean => {
    if (!canEdit || !scale || shown.length === 0) return false;
    const last = shown.at(-1) as Ohlc;
    const lx = xOf(shown.length - 1);
    const inColumn = Math.abs(px - lx) <= Math.max(10, slot);
    const inRange = py >= y(last.h) - 12 && py <= y(last.l) + 12;
    const onLine = editTarget !== null && Math.abs(py - y(editTarget)) <= 8 && px <= plotW;
    return (inColumn && inRange) || onLine;
  };

  const local = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const toPrice = (py: number) => (scale ? yToPrice(scale, PAD_T, plotH, Math.min(HEIGHT - PAD_B, Math.max(PAD_T, py))) : null);

  const onDown = (e: PointerEvent<HTMLCanvasElement>) => {
    const p = local(e);
    if (!hits(p.x, p.y)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    frozen.current = scale;
    setDragging(true);
    const v = toPrice(p.y);
    if (v !== null) onTarget(v);
  };
  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const p = local(e);
    if (!dragging) {
      setHover(hits(p.x, p.y));
      return;
    }
    const v = toPrice(p.y);
    if (v !== null) onTarget(v);
  };
  const onUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!dragging) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    frozen.current = null;
    setDragging(false);
  };

  // Keyboard: arrows move the target by a small step (Shift: ×10), starting from the live price.
  const onKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (!canEdit || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const base = editTarget ?? price;
    if (base === null) return;
    const tick = 10 ** -decimals;
    const stepP = Math.max(tick, roundTo(base * 0.0002, decimals)) * (e.shiftKey ? 10 : 1);
    onTarget(base + (e.key === 'ArrowUp' ? stepP : -stepP));
  };

  return (
    <div ref={wrapRef} className="w-full min-w-0 overflow-hidden">
      <canvas
        ref={canvasRef}
        style={{ width, height: HEIGHT, cursor: canEdit && (dragging || hover) ? 'ns-resize' : 'default', touchAction: 'none' }}
        tabIndex={canEdit ? 0 : -1}
        role="slider"
        aria-label="Preço de fechamento da vela atual"
        aria-valuenow={editTarget ?? price ?? undefined}
        aria-valuetext={editTarget !== null ? formatPrice(editTarget, decimals) : 'sem alvo'}
        aria-disabled={!canEdit}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onPointerLeave={() => !dragging && setHover(false)}
        onKeyDown={onKey}
        className="block rounded-control"
      />
    </div>
  );
}
