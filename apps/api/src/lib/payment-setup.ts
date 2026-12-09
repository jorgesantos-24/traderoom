import type { Config } from '../config.js';
import { createEagleGateway } from './eagle.js';
import { webhookPath, type CryptoGateway, type PaymentGateway } from './gateway.js';
import { createNovusGateway } from './novus.js';
import { createNowPaymentsGateway } from './nowpayments.js';

export interface PaymentSetup {
  /** Takes new deposits and withdrawals; null = payments off. */
  gateway: PaymentGateway | null;
  /** Other configured gateways, still serving the transactions they hold. */
  previousGateways: PaymentGateway[];
  postbackUrl: string | null;
  /** Crypto deposits/withdrawals (NOWPayments); null = off. */
  crypto: CryptoGateway | null;
  cryptoPostbackUrl: string | null;
  /** The NOWPayments login is set, so crypto withdrawals can be sent. */
  cryptoWithdrawals: boolean;
}

/** Builds the gateways from the environment and picks the one for new transactions (see PAYMENT_PROVIDER). */
export function paymentSetup(config: Config, fetchImpl?: typeof fetch): PaymentSetup {
  const eagleKeys = [config.EAGLE_CLIENT_ID, config.EAGLE_PUBLIC_KEY, config.EAGLE_SECRET_KEY];
  const eagleSome = eagleKeys.some(Boolean);
  if (eagleSome && !eagleKeys.every(Boolean)) {
    throw new Error('EaglePay: set all of EAGLE_CLIENT_ID, EAGLE_PUBLIC_KEY and EAGLE_SECRET_KEY (or none).');
  }
  const eagle =
    config.EAGLE_CLIENT_ID && config.EAGLE_PUBLIC_KEY && config.EAGLE_SECRET_KEY
      ? createEagleGateway({
          clientId: config.EAGLE_CLIENT_ID,
          publicKey: config.EAGLE_PUBLIC_KEY,
          secretKey: config.EAGLE_SECRET_KEY,
          baseUrl: config.EAGLE_API_URL,
          fetch: fetchImpl,
        })
      : null;
  const novus = config.NOVUS_API_KEY
    ? createNovusGateway({
        apiKey: config.NOVUS_API_KEY,
        webhookSecret: config.NOVUS_WEBHOOK_SECRET,
        baseUrl: config.NOVUS_API_URL,
        fetch: fetchImpl,
      })
    : null;

  const wanted = config.PAYMENT_PROVIDER ?? (eagle ? 'eagle' : novus ? 'novus' : null);
  const gateway = wanted === 'eagle' ? eagle : wanted === 'novus' ? novus : null;
  if (wanted && !gateway) {
    throw new Error(
      wanted === 'eagle'
        ? 'PAYMENT_PROVIDER=eagle needs EAGLE_CLIENT_ID, EAGLE_PUBLIC_KEY and EAGLE_SECRET_KEY.'
        : 'PAYMENT_PROVIDER=novus needs NOVUS_API_KEY.',
    );
  }
  const previousGateways = [eagle, novus].filter((g): g is PaymentGateway => g !== null && g !== gateway);
  const postbacks = config.PAYMENT_POSTBACKS ?? config.NOVUS_POSTBACKS ?? false;
  if (Boolean(config.NOWPAYMENTS_API_KEY) !== Boolean(config.NOWPAYMENTS_IPN_SECRET)) {
    throw new Error('NOWPayments: set both NOWPAYMENTS_API_KEY and NOWPAYMENTS_IPN_SECRET (or neither).');
  }
  const crypto =
    config.NOWPAYMENTS_API_KEY && config.NOWPAYMENTS_IPN_SECRET
      ? createNowPaymentsGateway({
          apiKey: config.NOWPAYMENTS_API_KEY,
          ipnSecret: config.NOWPAYMENTS_IPN_SECRET,
          email: config.NOWPAYMENTS_EMAIL,
          password: config.NOWPAYMENTS_PASSWORD,
          twoFactorSecret: config.NOWPAYMENTS_2FA_SECRET,
          baseUrl: config.NOWPAYMENTS_API_URL,
          fetch: fetchImpl,
        })
      : null;
  return {
    gateway,
    previousGateways,
    postbackUrl: gateway && postbacks ? `${config.PUBLIC_ORIGIN}${webhookPath(gateway.name)}` : null,
    crypto,
    cryptoPostbackUrl: crypto && postbacks ? `${config.PUBLIC_ORIGIN}${webhookPath(crypto.name)}` : null,
    cryptoWithdrawals: crypto !== null && Boolean(config.NOWPAYMENTS_EMAIL && config.NOWPAYMENTS_PASSWORD),
  };
}
