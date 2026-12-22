import type { FastifyBaseLogger } from "fastify";
import { createMailer, type Mailer } from "./modules/mail/mailer.js";
import { InvoiceMailer } from "./modules/mail/invoice-mailer.js";
import type pg from "pg";
import type { Env } from "./config/env.js";
import { createDb, type Database } from "./db/client.js";
import { AuthService } from "./modules/auth/auth.service.js";
import { OtpService } from "./modules/auth/otp.js";
import { AppleVerifier } from "./modules/auth/providers/apple.js";
import { FacebookVerifier } from "./modules/auth/providers/facebook.js";
import { GoogleVerifier } from "./modules/auth/providers/google.js";
import type { SocialProvider, SocialVerifier } from "./modules/auth/providers/types.js";
import { createSmsSender, type SmsSender } from "./modules/auth/sms.js";
import { WhatsAppOtp, type CodeSender } from "./modules/auth/whatsapp.js";
import { TokenService } from "./modules/auth/tokens.js";
import { BookingService, DEFAULT_RULES, type BookingRules } from "./modules/bookings/booking.service.js";
import { BookingPhotoService } from "./modules/bookings/booking-photos.service.js";
import { BookingContactService } from "./modules/bookings/booking-contact.service.js";
import { NoCallBridge, TwilioCallBridge, type CallBridge } from "./modules/calls/masked-call.js";
import { VoiceService } from "./modules/calls/voice.service.js";
import { InAppCallService } from "./modules/calls/in-app-call.service.js";
import { createMediaRooms, type MediaRooms } from "./modules/calls/livekit.js";
import { NotificationService } from "./modules/notifications/notification.service.js";
import { JobQueue } from "./lib/resilience.js";
import { ExpoPush, NoopPush, type PushSender } from "./modules/notifications/push.js";
import type { HostedCardGateway } from "./modules/payments/gateways.js";
import { configureSealing } from "./lib/sealed.js";
import { ZiinaGateway } from "./modules/payments/ziina.gateway.js";
import { PaymentService } from "./modules/payments/payment.service.js";
import { AdminService } from "./modules/admin/admin.service.js";
import { StaffService } from "./modules/staff/staff.service.js";
import { SupplierService } from "./modules/suppliers/supplier.service.js";
import { AutoAssignService } from "./modules/bookings/auto-assign.js";
import { PunctualityService } from "./modules/tickets/punctuality.js";
import { CashService } from "./modules/staff/cash.service.js";
import { TicketService } from "./modules/tickets/ticket.service.js";
import { SupplierAccountService } from "./modules/suppliers/supplier-accounts.js";
import { PricingService, defaultPricing, pricing } from "./modules/catalog/pricing.js";
import { PromotionService } from "./modules/promotions/promotion.service.js";
import { SupportService } from "./modules/support/support.service.js";
import { SubscriptionService } from "./modules/subscriptions/subscription.service.js";
import { RealtimeHub } from "./modules/tracking/realtime.js";
import { UserService } from "./modules/users/user.service.js";

/** Everything the routes need, wired once. Tests pass overrides for external services. */
export interface Container {
  env: Env;
  db: Database;
  pool: pg.Pool;
  hub: RealtimeHub;
  sms: SmsSender;
  push: PushSender;
  verifiers: Record<SocialProvider, SocialVerifier>;
  tokens: TokenService;
  otp: OtpService;
  auth: AuthService;
  notifications: NotificationService;
  bookings: BookingService;
  staff: StaffService;
  suppliers: SupplierService;
  supplierAccounts: SupplierAccountService;
  dispatch: AutoAssignService;
  punctuality: PunctualityService;
  cash: CashService;
  tickets: TicketService;
  prices: PricingService;
  users: UserService;
  hosted: HostedCardGateway;
  payments: PaymentService;
  admin: AdminService;
  mailer: Mailer;
  invoices: InvoiceMailer;
  subscriptions: SubscriptionService;
  promotions: PromotionService;
  support: SupportService;
  bookingPhotos: BookingPhotoService;
  bookingContact: BookingContactService;
  voice: VoiceService;
  calls: InAppCallService;
}

export interface ContainerOverrides {
  sms?: SmsSender;
  whatsapp?: CodeSender;
  push?: PushSender;
  verifiers?: Partial<Record<SocialProvider, SocialVerifier>>;
  bookingRules?: Partial<BookingRules>;
  hosted?: HostedCardGateway;
  mailer?: Mailer;
  callBridge?: CallBridge;
  media?: MediaRooms;
}

export function createContainer(env: Env, log: FastifyBaseLogger, overrides: ContainerOverrides = {}): Container {
  configureSealing(env.DATA_ENCRYPTION_KEY);
  const { db, pool } = createDb(env.DATABASE_URL, env.DATABASE_POOL_MAX, { statementTimeoutMs: 30_000 });
  const hub = new RealtimeHub();
  const sms = overrides.sms ?? createSmsSender(env, log);
  const push = overrides.push ?? (env.PUSH_ENABLED ? new ExpoPush(env.EXPO_ACCESS_TOKEN, log) : new NoopPush());
  const verifiers: Record<SocialProvider, SocialVerifier> = {
    google: overrides.verifiers?.google ?? new GoogleVerifier(env.GOOGLE_CLIENT_IDS),
    apple: overrides.verifiers?.apple ?? new AppleVerifier(env.APPLE_BUNDLE_IDS),
    facebook: overrides.verifiers?.facebook ?? new FacebookVerifier(env.FACEBOOK_APP_ID, env.FACEBOOK_APP_SECRET),
  };
  const tokens = new TokenService(db, {
    secret: env.JWT_SECRET,
    accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
  });
  // WhatsApp sign-in codes when Meta's WhatsApp Cloud API is set up; SMS otherwise and as the fallback.
  const whatsapp =
    overrides.whatsapp ??
    (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID
      ? new WhatsAppOtp({
          token: env.WHATSAPP_TOKEN,
          phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
          template: env.WHATSAPP_OTP_TEMPLATE,
          languages: { en: env.WHATSAPP_OTP_LANG, ar: env.WHATSAPP_OTP_LANG_AR },
          apiVersion: env.WHATSAPP_API_VERSION,
        })
      : undefined);
  const otp = new OtpService(db, sms, {
    pepper: env.OTP_PEPPER,
    ttlSeconds: env.OTP_TTL_SECONDS,
    reviewPhones: env.OTP_REVIEW_PHONES,
    reviewCode: env.OTP_REVIEW_CODE,
    resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
  }, whatsapp, log);
  const auth = new AuthService(db, tokens, otp, verifiers);
  const pushQueue = new JobQueue({
    inline: env.NODE_ENV === "test",
    concurrency: 4,
    retries: 3,
    onError: (err, name) => log.warn({ err, job: name }, "background job gave up after retries"),
  });
  const notifications = new NotificationService(db, push, hub, log, pushQueue);
  const bookings = new BookingService(db, notifications, hub, {
    ...DEFAULT_RULES,
    etaSpeedKmh: env.ETA_AVERAGE_SPEED_KMH,
    ...overrides.bookingRules,
  });
  const callBridge =
    overrides.callBridge ??
    (env.TWILIO_VOICE_NUMBER && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN
      ? new TwilioCallBridge(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, env.TWILIO_VOICE_NUMBER, log)
      : new NoCallBridge());
  const voice = new VoiceService(db, callBridge, { publicUrl: env.PUBLIC_URL, voiceNumber: env.TWILIO_VOICE_NUMBER, costPerMinUsd: env.CALL_COST_PER_MIN_USD });
  const media = overrides.media ?? createMediaRooms(env, log);
  const calls = new InAppCallService(db, bookings, notifications, hub, env, media);
  const bookingContact = new BookingContactService(db, bookings, notifications, hub, voice);
  const bookingPhotos = new BookingPhotoService(db, bookings, notifications, hub, { publicUrl: env.PUBLIC_URL, secret: env.JWT_SECRET });
  const staff = new StaffService(db, bookings, hub, {
    historyMinIntervalSeconds: env.LOCATION_HISTORY_MIN_INTERVAL_SECONDS,
    etaSpeedKmh: env.ETA_AVERAGE_SPEED_KMH,
  });
  const users = new UserService(db, tokens, bookings);
  // Card, Apple Pay and Google Pay: all through Ziina.
  const ziina = new ZiinaGateway(env.ZIINA_API_URL, env.ZIINA_API_KEY, { webhookSecret: env.ZIINA_WEBHOOK_SECRET });
  const hosted = overrides.hosted ?? ziina;
  if (!overrides.hosted && ziina.configured && env.PUBLIC_URL.startsWith("https://")) {
    ziina
      .registerWebhook(`${env.PUBLIC_URL}/v1/webhooks/ziina`)
      .then(() => log.info("Ziina webhook registered"))
      .catch((err: unknown) => log.error({ err }, "Ziina webhook registration failed; payments still confirm when customers return to the app"));
  }
  const payments = new PaymentService(
    db,
    bookings,
    notifications,
    hosted,
    {
      vatRate: env.VAT_RATE,
      companyTrn: env.COMPANY_TRN,
      publicUrl: env.PUBLIC_URL,
      appScheme: env.APP_SCHEME,
      get cardFeePercent() {
        return pricing().cardFeePercent;
      },
      get serviceFeeAed() {
        return pricing().serviceFeeAed;
      },
      get serviceFeePercent() {
        return pricing().serviceFeePercent;
      },
      cashDepositPercent: env.CASH_DEPOSIT_PERCENT,
    },
    log,
  );
  const admin = new AdminService(db, tokens, env);
  const suppliers = new SupplierService(db, tokens, (...a) => admin.audit(...a));
  const supplierAccounts = new SupplierAccountService(db, (...a) => admin.audit(...a));
  const prices = new PricingService(db, defaultPricing(0, env.SERVICE_FEE_PERCENT));
  const mailer = overrides.mailer ?? createMailer(env, log);
  const invoices = new InvoiceMailer(db, payments, notifications, mailer, { publicUrl: env.PUBLIC_URL }, log);
  bookings.onStatusChange(async (booking) => {
    if (booking.status === "completed") void invoices.sendIfDue(booking.id);
  });
  const subscriptions = new SubscriptionService(db, bookings, notifications);
  const promotions = new PromotionService(db, bookings, notifications);
  const support = new SupportService(db, notifications, hub, admin, {
    get cardFeePercent() {
      return pricing().cardFeePercent;
    },
  });
  bookings.onPriced((bookingId) => promotions.refresh(bookingId));
  bookings.onStatusChange(async (booking) => {
    await promotions.onBookingStatus(booking).catch((err: unknown) => log.error({ err }, "referral / wallet update failed"));
  });
  payments.onPaid((bookingId) => promotions.onBookingPaid(bookingId));
  payments.onPaid((bookingId) => subscriptions.onBookingPaid(bookingId));
  payments.onPaid((bookingId) => bookings.confirmPaid(bookingId));
  const dispatch = new AutoAssignService(db, bookings, { mode: env.DISPATCH_MODE }, (...a) => admin.audit(...a), log);
  bookings.onStatusChange(async (booking, from) => {
    await dispatch.onStatusChange(booking, from).catch((err: unknown) => log.error({ err }, "auto-assign failed"));
  });
  const punctuality = new PunctualityService(db, () => dispatch.settings(), notifications, (...a) => admin.audit(...a), log);
  const tickets = new TicketService(db, notifications, hub, punctuality);
  const cash = new CashService(db, notifications, (...a) => admin.audit(...a));
  bookings.onStatusChange(async (booking) => {
    await punctuality.onStatusChange(booking).catch((err: unknown) => log.error({ err }, "lateness check failed"));
  });
  payments.onPaid((bookingId) => invoices.sendIfDue(bookingId));
  return { env, db, pool, hub, sms, push, verifiers, tokens, otp, auth, notifications, bookings, bookingPhotos, bookingContact, voice, calls, staff, suppliers, supplierAccounts, dispatch, punctuality, cash, tickets, users, hosted, payments, admin, mailer, invoices, subscriptions, promotions, support, prices };
}
