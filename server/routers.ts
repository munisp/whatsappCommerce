import { COOKIE_NAME } from "@shared/const";
import { z } from "zod";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { adminProcedure, publicProcedure, router } from "./_core/trpc";
import { parse as parseCookieHeader } from "cookie";
import { verifySessionToken } from "./_core/auth";
import { revokeAllUserSessions, revokeSessionJti } from "./_core/sdk";
import { tenantRouter } from "./routers/tenant";
import { featureRolloutRouter } from "./routers/featureRollout";
import { tenantConfigRouter } from "./routers/tenantConfig";
import { productRouter } from "./routers/product";
import { conversationRouter } from "./routers/conversation";
import { escalationRouter } from "./routers/escalation";
import { orderRouter } from "./routers/order";
import { paymentRouter } from "./routers/payment";
import { agentRouter } from "./routers/agent";
import { analyticsRouter } from "./routers/analytics";
import { twentyRouter } from "./routers/twenty";
import { odooRouter } from "./routers/odoo";
import { menuRouter } from "./routers/menu";
import { templateRouter } from "./routers/template";
import { templateVersionsRouter } from "./routers/templateVersions";
import { broadcastRouter } from "./routers/broadcast";
import { waTemplatesRouter } from "./routers/waTemplates";
import { ctwaRouter } from "./routers/ctwa";
import { inventoryRouter } from "./routers/inventory";
// === W46 inventory-depth ===
import { inventoryDepthRouter } from "./routers/inventoryDepth";
// === END W46 inventory-depth ===
import { broadcastAbRouter } from "./routers/broadcastAb";
import { journeysRouter } from "./routers/journeys";
import { consentsRouter } from "./routers/consents";
import { onboardingRouter } from "./routers/onboarding";
import { onboardingStaffRouter } from "./routers/onboardingStaff"; // === W47 merchant ===
import { kycRouter } from "./routers/kyc";
import { heartbeatRouter } from "./routers/heartbeat";
import { nlpRouter } from "./routers/nlp";
import { catalogBootstrapRouter } from "./routers/catalogBootstrap";
import { orderCrudRouter } from "./routers/orderCrud";
// === W68 goal-basket ===
import { goalBasketRouter } from "./routers/goalBasket";
// === END W68 goal-basket ===
// === W70 gift-mealplan-group ===
import { groupBasketRouter } from "./routers/groupBasket";
// === END W70 gift-mealplan-group ===
// === W71 photo-budget-merchant-lifeevent ===
import { budgetLockRouter } from "./routers/budgetLock";
import { merchantGoalRouter } from "./routers/merchantGoal";
import { lifeEventPlaybookRouter } from "./routers/lifeEventPlaybooks";
// === END W71 photo-budget-merchant-lifeevent ===
// === W46 uc-money (Coder C) ===
import { ucMoneyRouter } from "./routers/ucMoney";
// === END W46 uc-money ===
import { buyerCreditRouter } from "./routers/buyerCredit";
// === W56 credit ===
import { creditScoringRouter } from "./routers/creditScoring";
import { bureauRouter } from "./routers/bureau";
import { creditServicingRouter } from "./routers/creditServicing";
import { creditInsuranceRouter } from "./routers/creditInsurance";
// === END W56 credit ===
import { rmaRouter } from "./routers/rma";
import { exchangesRouter } from "./routers/exchanges"; // === W43 exchanges (Coder B) ===
// === W44 giftcards-referrals (Coder A) ===
import { giftCardsRouter, referralsRouter } from "./routers/giftCards";
// === END W44 giftcards-referrals ===
import { subscriptionPlansRouter, digitalPinsRouter } from "./routers/w44SubscriptionsPins"; // === W44 deposits-subs-digital (Coder C) ===
import { codRouter } from "./routers/cod";
import { promosRouter } from "./routers/promos";
import { customersRouter } from "./routers/customers";
import { crmRouter } from "./routers/crm";
import { invoiceRouter } from "./routers/invoice";
import { paymentGatewayRouter } from "./routers/paymentGateway";
import { tenantPortalRouter } from "./routers/tenantPortal";
import { tenantInviteRouter } from "./routers/tenantInvite";
import { mlOpsRouter, mlAbTestRouter, datasetSnapshotRouter } from "./routers/mlOps";
import { reconciliationRouter } from "./routers/reconciliation";
import { cogsDisputeRouter } from "./routers/cogsDispute";
import { keycloakRouter } from "./routers/keycloak";
import { phoneAuthRouter } from "./routers/phoneAuth";
import { whatsappNotificationsRouter } from "./routers/whatsappNotifications";
import { quickReplyTemplatesRouter } from "./routers/quickReplyTemplates";
import { revenueRouter } from "./routers/revenue";
import { escrowRouter, escrowDisputeRouter, walletRouter, timelineAttachmentRouter } from "./routers/escrow";
import { logisticsRouter } from "./routers/logistics";
import { trackingRouter } from "./routers/tracking";
import { meteringRouter } from "./routers/metering";
import { notificationsRouter } from "./routers/notifications";
import { slaRouter } from "./routers/sla";
import { evidencePortalRouter } from "./routers/evidencePortal";
import { receiptScanRouter } from "./routers/receiptScan";
import { onboardingProgressRouter } from "./routers/onboardingProgress";
import { slaExtensionRouter } from "./routers/slaExtension";

import { medusaOnboardingRouter } from "./routers/medusaOnboarding";
import { odooMedusaBridgeRouter } from "./routers/odooMedusaBridge";
import { visualInventoryRouter } from "./routers/visualInventory";
import { taxonomyRouter } from "./routers/taxonomy";
import { geoRouter } from "./routers/geo";
import { labelStudioRouter } from "./routers/labelStudio";
import { viCorrectionsRouter } from "./routers/viCorrections";
import { productImagesRouter } from "./routers/productImages";
import { alertRulesRouter } from "./routers/alertRules";
import { operatorTemplatesRouter } from "./routers/operatorTemplates";
import { whatsappMediaRouter } from "./routers/whatsappMedia";
import { b2bRouter } from "./routers/b2b";
import { channelsRouter } from "./routers/channels";
import { marketplaceRouter } from "./routers/marketplace";
import { tradeCreditRouter } from "./routers/tradeCredit";
import { mobileMoneyRouter } from "./routers/mobileMoney";
import { serviceCommerceRouter } from "./routers/serviceCommerce";
import { analyticsBIRouter } from "./routers/analyticsBI";
import { complianceRouter } from "./routers/compliance";
import { copilotRouter } from "./routers/copilot";
import { medusaRouter } from "./routers/medusa";
import { webhookDlqRouter } from "./routers/webhookDlq";
import { provisioningRouter } from "./routers/provisioning";
import { fineTuneRouter } from "./routers/fineTune";
import { tenantAnalyticsRouter } from "./routers/tenantAnalytics";
import { platformOverviewRouter } from "./routers/platformOverview";
import { deliveryReceiptsRouter } from "./routers/deliveryReceipts";
import { hermesRouter } from "./routers/hermes";
import { aiRouter } from "./routers/ai";
import { apisixRouter } from "./routers/apisix";
import { privacyRouter } from "./routers/privacy";
import { fraudCaseRouter } from "./routers/fraudCase";
import { reportRouter } from "./routers/report";
import { auditRouter } from "./routers/audit";
import { integrationsRouter } from "./routers/integrations";
import { procurementRouter } from "./routers/procurement";
import { creditFacilitiesRouter } from "./routers/creditFacilities";
import { manufacturerProgramsRouter } from "./routers/manufacturerPrograms";
import { creditRepayRouter } from "./routers/creditRepay";
import { onboardingCopilotRouter } from "./routers/onboardingCopilot";
import { membershipRouter } from "./routers/membership";
import { driversRouter } from "./routers/drivers"; // replaces the retired per-tenant riders.ts (2026-09-26)
import { riderRouter } from "./routers/rider"; // per-order rider links + the handover (PIN + photo)
// === W31 approvals (Coder C) ===
import { approvalsRouter } from "./routers/approvals";
// === END W31 approvals ===
// === W33 embedded-api ===
import { embeddedRouter } from "./routers/embedded";
// === END W33 embedded-api ===
// === W34 otel-sidecars (Coder C) ===
import { telemetryRouter } from "./routers/telemetry";
// === W46 uc-docs (Coder D) ===
import { ucDocsRouter } from "./routers/ucDocs";
// === W58 statements ===
import { walletStatementsRouter } from "./routers/walletStatements";
// === END W58 statements ===
// === W59 banking-pos ===
import { payoutAccountsRouter } from "./routers/payoutAccounts";
import { agentBankingRouter } from "./routers/agentBanking";
import { posPaymentsRouter } from "./routers/posPayments";
// === END W59 banking-pos ===
// === END W46 uc-docs ===
// === END W34 otel-sidecars ===
import { erpProvisionRouter } from "./routers/erpProvision";
import { embeddedSignupRouter } from "./routers/embeddedSignup";
import { shopifyIntegrationRouter } from "./routers/shopifyIntegration";
// === W27 bookkeeping ===
import { bookkeepingRouter } from "./routers/bookkeeping";
// === W27 savings-insurance-vouchers (Coder G) ===
import { insuranceRouter, stokvelRouter, vouchersRouter } from "./routers/savings";
export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(async ({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      // W12 session hardening: revoke the current token's jti so it cannot
      // be replayed even before its 12h expiry.
      try {
        const cookies = parseCookieHeader(ctx.req.headers.cookie ?? "");
        const token = cookies["wa_session"] ?? cookies["session"];
        const payload = token ? verifySessionToken(token) : null;
        if (payload?.jti) {
          await revokeSessionJti(
            payload.jti,
            payload.uid ?? null,
            new Date((payload.exp ?? Math.floor(Date.now() / 1000)) * 1000),
          );
        }
      } catch (err) {
        // Logout must never fail because revocation storage is unavailable.
        console.warn("[auth.logout] session revocation failed:", (err as Error)?.message);
      }
      // Bug: this only ever cleared the legacy "app_session_id" cookie
      // (COOKIE_NAME) — a holdover from the pre-Keycloak "Manus" auth system.
      // The app has authenticated via the "wa_session" cookie since the
      // Keycloak migration (see _core/oauth.ts), which this never touched —
      // so sign-out cleared a cookie nobody has, leaving the real session
      // cookie live. That's the ONLY reason startLogout()'s Keycloak
      // redirect ever looked like "sign out doesn't work": the SSO session
      // ended correctly, but this app's own cookie silently kept the user
      // signed in on the very next request. Clear both — "wa_session" for
      // every current session, COOKIE_NAME for any pre-migration holdout.
      ctx.res.clearCookie("wa_session", { ...cookieOptions, maxAge: -1 });
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
    /** W12: admin kill-switch — revoke ALL sessions for a user. */
    revokeUserSessions: adminProcedure
      .input(z.object({ userId: z.union([z.string().min(1), z.number()]) }))
      .mutation(async ({ input }) => {
        await revokeAllUserSessions(input.userId);
        return { success: true } as const;
      }),
  }),
  membership: membershipRouter,
  drivers: driversRouter,
  rider: riderRouter,
  // === W31 approvals (Coder C) ===
  approvals: approvalsRouter,
  // === END W31 approvals ===
  // === W33 embedded-api ===
  embedded: embeddedRouter,
  // === END W33 embedded-api ===
  tenant: tenantRouter,
  featureRollout: featureRolloutRouter,
  tenantConfig: tenantConfigRouter,
  product: productRouter,
  conversation: conversationRouter,
  escalation: escalationRouter,
  order: orderRouter,
  payment: paymentRouter,
  agent: agentRouter,
  analytics: analyticsRouter,
  twenty: twentyRouter,
  odoo: odooRouter,
  menu: menuRouter,
  template: templateRouter,
  templateVersions: templateVersionsRouter,
  broadcast: broadcastRouter,
  waTemplates: waTemplatesRouter,
  ctwa: ctwaRouter,
  inventory: inventoryRouter,
  // === W46 inventory-depth ===
  inventoryDepth: inventoryDepthRouter,
  // === END W46 inventory-depth ===
  broadcastAb: broadcastAbRouter,
  journeys: journeysRouter,
  consents: consentsRouter,
  onboarding: onboardingRouter,
  onboardingStaff: onboardingStaffRouter, // === W47 merchant === ONB-M-12
  kyc: kycRouter,
  heartbeat: heartbeatRouter,
  nlp: nlpRouter,
  catalogBootstrap: catalogBootstrapRouter,
  orderCrud: orderCrudRouter,
  // === W68 goal-basket ===
  goalBasket: goalBasketRouter,
  // === W70 gift-mealplan-group ===
  groupBasket: groupBasketRouter,
  // === END W70 gift-mealplan-group ===
  // === W71 photo-budget-merchant-lifeevent ===
  budgetLock: budgetLockRouter,
  merchantGoal: merchantGoalRouter,
  lifeEventPlaybooks: lifeEventPlaybookRouter,
  // === END W71 photo-budget-merchant-lifeevent ===
  // === END W68 goal-basket ===
  // === W46 uc-money (Coder C): auctions + tips + donations + amendments ===
  ucMoney: ucMoneyRouter,
  // === END W46 uc-money ===
  buyerCredit: buyerCreditRouter,
  // === W56 credit ===
  creditScoring: creditScoringRouter,
  bureau: bureauRouter,
  creditInsurance: creditInsuranceRouter,
  creditServicing: creditServicingRouter,
  // === END W56 credit ===
  // === W41 rma-fx (Coder C): returns lifecycle + display-FX config ===
  rma: rmaRouter,
  // === END W41 rma-fx ===
  // === W43 exchanges (Coder B): exchange lifecycle ===
  exchanges: exchangesRouter,
  // === END W43 exchanges ===
  // === W44 giftcards-referrals (Coder A): merchant gift card + referral admin ===
  giftCards: giftCardsRouter,
  referrals: referralsRouter,
  // === END W44 giftcards-referrals ===
  // === W44 deposits-subs-digital (Coder C): subscription plans + PIN batches ===
  subscriptionPlans: subscriptionPlansRouter,
  digitalPins: digitalPinsRouter,
  // === END W44 deposits-subs-digital ===
  cod: codRouter,
  promos: promosRouter,
  customers: customersRouter,
  crm: crmRouter,
  invoice: invoiceRouter,
  paymentGateway: paymentGatewayRouter,
  tenantPortal: tenantPortalRouter,
  tenantInvite: tenantInviteRouter,
  mlOps: mlOpsRouter,
  mlAbTest: mlAbTestRouter,
  datasetSnapshot: datasetSnapshotRouter,
  reconciliation: reconciliationRouter,
  keycloak: keycloakRouter,
  phoneAuth: phoneAuthRouter,
  whatsappNotifications: whatsappNotificationsRouter,
  quickReplyTemplates: quickReplyTemplatesRouter,
  cogsDispute: cogsDisputeRouter,
  alertRules: alertRulesRouter,
  revenue: revenueRouter,
  escrow: escrowRouter,
  escrowDispute: escrowDisputeRouter,
  wallet: walletRouter,
  logistics: logisticsRouter,
  metering: meteringRouter,
  tracking: trackingRouter,
  notifications: notificationsRouter,
  timelineAttachment: timelineAttachmentRouter,
  sla: slaRouter,
  evidencePortal: evidencePortalRouter,
  receiptScan: receiptScanRouter,
  onboardingProgress: onboardingProgressRouter,
  slaExtension: slaExtensionRouter,
  operatorTemplates: operatorTemplatesRouter,
  whatsappMedia: whatsappMediaRouter,
  b2b: b2bRouter,
  channels: channelsRouter,
  marketplace: marketplaceRouter,
  mobileMoney: mobileMoneyRouter,
  serviceCommerce: serviceCommerceRouter,
  analyticsBI: analyticsBIRouter,
  compliance: complianceRouter,
  copilot: copilotRouter,
  medusa: medusaRouter,
  webhookDlq: webhookDlqRouter,
  provisioning: provisioningRouter,
  medusaOnboarding: medusaOnboardingRouter,
  odooMedusaBridge: odooMedusaBridgeRouter,
  visualInventory: visualInventoryRouter,
  taxonomy: taxonomyRouter,
  geo: geoRouter,
  labelStudio: labelStudioRouter,
  viCorrections: viCorrectionsRouter,
  productImages: productImagesRouter,
  fineTune: fineTuneRouter,
  tenantAnalytics: tenantAnalyticsRouter,
  platformOverview: platformOverviewRouter,
  deliveryReceipts: deliveryReceiptsRouter,
  hermes: hermesRouter,
  infra: infraRouter,
  temporal: temporalRouter,
  temporalInternal: temporalInternalRouter,
  orchestrator: orchestratorRouter,
  search: searchRouter,
  ai: aiRouter,
  apisix: apisixRouter,
  privacy: privacyRouter,
  fraudCase: fraudCaseRouter,
  report: reportRouter,
  audit: auditRouter,
  integrations: integrationsRouter,
  tradeCredit: tradeCreditRouter,
  creditFacilities: creditFacilitiesRouter,
  manufacturerPrograms: manufacturerProgramsRouter,
  creditRepay: creditRepayRouter,
  procurement: procurementRouter,
  onboardingCopilot: onboardingCopilotRouter,
  erpProvision: erpProvisionRouter,
  embeddedSignup: embeddedSignupRouter,
  shopifyIntegration: shopifyIntegrationRouter,
  // === W27 catalog-ai ===
  catalogAI: catalogAIRouter,
  // === W27 bookkeeping ===
  bookkeeping: bookkeepingRouter,
  // === W27 storefront-i18n ===
  storefront: storefrontRouter,
  i18n: i18nRouter,
  // === W27 credit ===
  credit: creditRouter,
  // === W27 delivery-loyalty-reviews (Coder E) ===
  deliveryAggregation: deliveryRouter,
  loyalty: loyaltyRouter,
  reviews: reviewsRouter,
  // === END W27 ===
  // === W27 B2B wholesale marketplace + group buying (Coder F) ===
  wholesale: wholesaleRouter,
  groupBuy: groupBuyRouter,
  // === END W27 Coder F ===
  // === W27 savings-insurance-vouchers (Coder G) ===
  stokvel: stokvelRouter,
  insurance: insuranceRouter,
  vouchers: vouchersRouter,
  // === W28 odoo-sync (Coder A) ===
  odooSync: odooSyncRouter,
  // === END W28 odoo-sync ===
  // === W31 vendor-bills (Coder A) ===
  vendorBills: vendorBillsRouter,
  // === END W31 vendor-bills ===
  // === W31 scheduled-batch (Coder B) ===
  scheduledPayments: scheduledPaymentsRouter,
  // === END W31 scheduled-batch ===
  // === W31 ar-invoices (Coder D) ===
  arInvoices: arInvoicesRouter,
  // === END W31 ar-invoices ===
  // === W32 recurring-tiers (Coder B) ===
  recurringRules: recurringRulesRouter,
  // === END W32 recurring-tiers ===
  // === W32 earlypay-fx (Coder C) ===
  fxPayouts: fxPayoutsRouter,
  // === END W32 earlypay-fx ===
  // === W33 tax-statements ===
  taxStatements: taxStatementsRouter,
  // === END W33 tax-statements ===
  // === W33 ai-qa-forecast (Coder B) ===
  cashflow: cashflowRouter,
  // === END W33 ai-qa-forecast ===
  // === W34 otel-sidecars (Coder C) ===
  telemetry: telemetryRouter,
  // === END W34 otel-sidecars ===
  // === W46 uc-docs (Coder D): statements/proformas/agents/tier-pricing ===
  ucDocs: ucDocsRouter,
  // === END W46 uc-docs ===
  // === W58 statements === merchant wallet statements ===
  walletStatements: walletStatementsRouter,
  // === END W58 statements ===
  // === W59 banking-pos === payout accounts / agent CICO / POS sessions ===
  payoutAccounts: payoutAccountsRouter,
  agentBanking: agentBankingRouter,
  posPayments: posPaymentsRouter,
  // === END W59 banking-pos ===
  // === W53 EVENTS === merchant event/ticket mgmt + public storefront ===
  events: eventsRouter,
  // === END W53 EVENTS ===
  // === W54 capabilities (CAP-1) === consumer membership tiers admin ===
  membershipPlans: membershipPlansRouter,
  // === END W54 capabilities ===
  // === W64 intelligence (R1/R4) ===
  recs: recsRouter,
  prefill: prefillRouter,
  // === END W64 intelligence ===
  // === W65 conversational ===
  onboardingChat: onboardingChatRouter,
  commandBar: commandBarRouter,
  smartDefaults: smartDefaultsRouter,
  // === END W65 conversational ===
  // === W66 learning ===
  learning: learningRouter,
  // === END W66 learning ===
});
export type AppRouter = typeof appRouter;
import { infraRouter } from "./routers/infra";
import { searchRouter } from "./routers/search";
// === W64 intelligence (R1/R4) ===
import { recsRouter } from "./routers/recs";
import { prefillRouter } from "./routers/prefill";
// === END W64 intelligence ===
// === W65 conversational ===
import { onboardingChatRouter } from "./routers/onboardingChat";
import { commandBarRouter } from "./routers/commandBar";
import { smartDefaultsRouter } from "./routers/smartDefaults";
// === END W65 conversational ===
// === W66 learning ===
import { learningRouter } from "./routers/learning";
// === END W66 learning ===
import { temporalRouter } from "./routers/temporal";
import { temporalInternalRouter } from "./routers/temporalInternal";
import { orchestratorRouter } from "./routers/orchestrator";
// === W27 catalog-ai ===
import { catalogAIRouter } from "./routers/catalogAI";
// === W27 storefront-i18n ===
import { storefrontRouter } from "./routers/storefront";
import { i18nRouter } from "./routers/i18n";
// === W27 credit ===
import { creditRouter } from "./routers/credit";
// === W27 delivery-loyalty-reviews (Coder E) ===
import { deliveryRouter } from "./routers/delivery";
import { loyaltyRouter } from "./routers/loyalty";
import { reviewsRouter } from "./routers/reviews";
// === END W27 ===
// === W27 Coder F ===
import { wholesaleRouter } from "./routers/wholesale";
import { groupBuyRouter } from "./routers/groupBuy";
// === W53 EVENTS ===
import { eventsRouter } from "./routers/events";
// === END W53 EVENTS ===
// === W54 capabilities (CAP-1) ===
import { membershipPlansRouter } from "./routers/membershipPlans";
// === END W54 capabilities ===
// === END W27 Coder F ===
// === W28 odoo-sync (Coder A) ===
import { odooSyncRouter } from "./routers/odooSync";
// === END W28 odoo-sync ===
// === W31 vendor-bills (Coder A) ===
import { vendorBillsRouter } from "./routers/vendorBills";
// === END W31 vendor-bills ===
// === W31 scheduled-batch (Coder B) ===
import { scheduledPaymentsRouter } from "./routers/payments2";
// === END W31 scheduled-batch ===
// === W31 ar-invoices (Coder D) ===
import { arInvoicesRouter } from "./routers/arInvoices";
// === END W31 ar-invoices ===
// === W32 recurring-tiers (Coder B) ===
import { recurringRulesRouter } from "./routers/recurringRules";
// === END W32 recurring-tiers ===

// === W32 earlypay-fx (Coder C) ===
import { fxPayoutsRouter } from "./routers/fxPayouts";
// === END W32 earlypay-fx ===
// === W33 tax-statements ===
import { taxStatementsRouter } from "./routers/taxStatements";
// === END W33 tax-statements ===
// === W33 ai-qa-forecast (Coder B) ===
import { cashflowRouter } from "./routers/cashflow";
// === END W33 ai-qa-forecast ===
