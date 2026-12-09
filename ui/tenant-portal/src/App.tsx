import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Toaster } from "@/components/ui/sonner";
// === W65 conversational ===
import CommandBar from "@/components/CommandBar";
// === END W65 conversational ===
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/NotFound";
import { Route, Router as WouterRouter, Switch, useLocation } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";

// Derived from BASE_URL (set directly from vite.config.ts's `base`, which
// only depends on the build `command`) rather than PROD/MODE — those follow
// Vite's `mode`, which a stray NODE_ENV in a loaded .env file can flip to
// "development" even during a real `vite build` (see .dockerignore).
const BASE_PATH = import.meta.env.BASE_URL.replace(/\/$/, "");
import ErrorBoundary from "@/components/ErrorBoundary";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { AuthGate } from "@ui-shared/AuthGate";
import Home from "@/pages/Home";
import PortalMagicLogin from "@/pages/portal/PortalMagicLogin";

// Tenant/merchant-facing routes only — platform-wide administration lives in
// ui/platform-admin. See ui/tenant-portal/ROUTES.md for the original triage;
// the "likely-duplicate pairs" it flagged as a follow-up decision have since
// been resolved (see the redirects in the route table below for which page
// won and why).
const TrackOrder = lazy(() => import("@/pages/TrackOrder"));
const EvidencePortal = lazy(() => import("@/pages/EvidencePortal"));
const SlaExtensionResponse = lazy(() => import("@/pages/SlaExtensionResponse"));

const PortalDashboard = lazy(() => import("@/pages/portal/PortalDashboard"));
const SsoCallback = lazy(() => import("@/pages/portal/SsoCallback"));
const MerchantWallet = lazy(() => import("@/pages/portal/MerchantWallet"));
// === W59 banking-pos ===
const AgentBanking = lazy(() => import("@/pages/portal/AgentBanking"));
const PosTerminals = lazy(() => import("@/pages/portal/PosTerminals"));
// === END W59 banking-pos ===
const OnboardingWizard = lazy(() => import("@/pages/portal/OnboardingWizard"));
const MerchantAnalytics = lazy(() => import("@/pages/portal/MerchantAnalytics"));

const Products = lazy(() => import("@/pages/Products"));
const WhatsAppMenuHub = lazy(() => import("@/pages/WhatsAppMenuHub"));
const InventoryHub = lazy(() => import("@/pages/InventoryHub"));
const SalesChannelsHub = lazy(() => import("@/pages/SalesChannelsHub"));
const MedusaHub = lazy(() => import("@/pages/MedusaHub"));
const OdooHub = lazy(() => import("@/pages/OdooHub"));
const SupplierDirectory = lazy(() => import("@/pages/SupplierDirectory"));
const Crm = lazy(() => import("@/pages/Crm"));
const Journeys = lazy(() => import("@/pages/Journeys"));
const Consents = lazy(() => import("@/pages/Consents"));
const CodBoard = lazy(() => import("@/pages/CodBoard"));
const ManufacturerCredit = lazy(() => import("@/pages/ManufacturerCredit"));
const ProcurementHub = lazy(() => import("@/pages/ProcurementHub"));
const CreditAccounts = lazy(() => import("@/pages/CreditAccounts"));
const SupplierApprovals = lazy(() => import("@/pages/SupplierApprovals"));
const IntegrationHealth = lazy(() => import("@/pages/IntegrationHealth"));
const Conversations = lazy(() => import("@/pages/Conversations"));
const MultiChannelHub = lazy(() => import("@/pages/MultiChannelHub"));
const BroadcastCampaigns = lazy(() => import("@/pages/BroadcastCampaigns"));
const TemplateLibrary = lazy(() => import("@/pages/TemplateLibrary"));
const WaTemplates = lazy(() => import("@/pages/WaTemplates"));
const OperatorTemplates = lazy(() => import("@/pages/OperatorTemplates"));
const TemplateVersions = lazy(() => import("@/pages/TemplateVersions"));
const WhatsAppMediaPortal = lazy(() => import("@/pages/WhatsAppMediaPortal"));
const Orders = lazy(() => import("@/pages/Orders"));
const OrderTimeline = lazy(() => import("@/pages/OrderTimeline"));
const DisputeManagement = lazy(() => import("@/pages/DisputeManagement"));
const Payments = lazy(() => import("@/pages/Payments"));
const MerchantEscrow = lazy(() => import("@/pages/MerchantEscrow"));
const MerchantRevenue = lazy(() => import("@/pages/MerchantRevenue"));
const Invoices = lazy(() => import("@/pages/Invoices"));
const MobileMoneyPortal = lazy(() => import("@/pages/MobileMoneyPortal"));
const AnalyticsBIDashboard = lazy(() => import("@/pages/AnalyticsBIDashboard"));
const IntegrationHub = lazy(() => import("@/pages/IntegrationHub"));
const TwentyCRM = lazy(() => import("@/pages/TwentyCRM"));
const TenantOnboardingWizard = lazy(() => import("@/pages/TenantOnboardingWizard"));
const OnboardingCopilot = lazy(() => import("@/pages/OnboardingCopilot"));
const IntegrationsSettings = lazy(() => import("@/pages/IntegrationsSettings"));
const TenantSettings = lazy(() => import("@/pages/TenantSettings"));
const DiscoverNearby = lazy(() => import("@/pages/DiscoverNearby"));
const MerchantGeoSettings = lazy(() => import("@/pages/MerchantGeoSettings"));
// === W55 ui-c ===
const ScheduledPayments = lazy(() => import("@/pages/ScheduledPayments"));
const RecurringRules = lazy(() => import("@/pages/RecurringRules"));
const ApprovalsInbox = lazy(() => import("@/pages/ApprovalsInbox"));
const EscalationInbox = lazy(() => import("@/pages/EscalationInbox"));
// Riders not wired in - see client/src/App.tsx's Riders comment (calls a
// retired per-tenant trpc.riders.* API that no longer exists server-side).
const InventoryDepth = lazy(() => import("@/pages/InventoryDepth"));
const BuyerCredit = lazy(() => import("@/pages/BuyerCredit"));
// === W57 risk-shield ===
const CreditInsurance = lazy(() => import("@/pages/CreditInsurance"));
// === END W57 risk-shield ===
// === W56 credit ===
const CreditScores = lazy(() => import("@/pages/CreditScores"));
const Bureau = lazy(() => import("@/pages/Bureau"));
// === END W56 credit ===
const ReturnsExchanges = lazy(() => import("@/pages/ReturnsExchanges"));
// === END W55 ui-c ===
// === W27 storefront-i18n ===
const Shop = lazy(() => import("@/pages/Shop"));
const StorefrontSettings = lazy(() => import("@/pages/StorefrontSettings"));
const CatalogAIDrafts = lazy(() => import("@/pages/CatalogAIDrafts"));
const CreditDashboard = lazy(() => import("@/pages/CreditDashboard"));
const DeliveryHub = lazy(() => import("@/pages/DeliveryHub"));
const GroupDeals = lazy(() => import("@/pages/GroupDeals"));
const InsurancePolicies = lazy(() => import("@/pages/InsurancePolicies"));
const LoyaltyConfig = lazy(() => import("@/pages/LoyaltyConfig"));
const ReviewsModeration = lazy(() => import("@/pages/ReviewsModeration"));
const SavingsCircles = lazy(() => import("@/pages/SavingsCircles"));
const VoucherPrograms = lazy(() => import("@/pages/VoucherPrograms"));
const WholesaleMarketplace = lazy(() => import("@/pages/WholesaleMarketplace"));
const MedusaStorefrontSettings = lazy(() => import("@/pages/MedusaStorefrontSettings"));
const PortalBookkeeping = lazy(() => import("@/pages/portal/PortalBookkeeping"));
const PortalOdooSettings = lazy(() => import("@/pages/portal/PortalOdooSettings"));
// === W55 ui-a ===
const EventsHub = lazy(() => import("@/pages/EventsHub"));
const MembershipPlans = lazy(() => import("@/pages/MembershipPlans"));
const GiftCards = lazy(() => import("@/pages/GiftCards"));
const SubscriptionPlans = lazy(() => import("@/pages/SubscriptionPlans"));
// === W55 ui-b === finance-document pages (ucDocs / vendorBills / arInvoices / taxStatements / fxPayouts / cashflow)
const DocumentsHub = lazy(() => import("@/pages/DocumentsHub"));
const VendorBills = lazy(() => import("@/pages/VendorBills"));
const ArInvoices = lazy(() => import("@/pages/ArInvoices"));
const TaxStatements = lazy(() => import("@/pages/TaxStatements"));
const FxPayouts = lazy(() => import("@/pages/FxPayouts"));
const Cashflow = lazy(() => import("@/pages/Cashflow"));
// === END W55 ui-b ===

function RouteFallback() {
  return (
    <div className="flex items-center justify-center min-h-[60vh]" aria-label="Loading page">
      <Loader2 className="w-8 h-8 animate-spin text-primary" />
    </div>
  );
}

function Router() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Switch>
        <Route path="/" component={Home} />
        <Route path="/track/:token" component={TrackOrder} />
        <Route path="/evidence/:token" component={EvidencePortal} />
        <Route path="/sla-extension/:token" component={SlaExtensionResponse} />

        <Route path="/portal" component={PortalDashboard} />
        {/* Magic-link login: matches the /portal/login?token=... links generated by server/routers/tenantInvite.ts */}
        <Route path="/portal/login" component={PortalMagicLogin} />
        <Route path="/portal/magic-login" component={PortalMagicLogin} />
        <Route path="/portal/sso-callback" component={SsoCallback} />
        <Route path="/portal/wallet" component={MerchantWallet} />
        {/* === W59 banking-pos === */}
        <Route path="/portal/agent-banking" component={AgentBanking} />
        <Route path="/portal/pos-terminals" component={PosTerminals} />
        {/* === END W59 banking-pos === */}
        <Route
          path="/portal/setup"
          component={() => <OnboardingWizard onComplete={() => { window.location.href = `${BASE_PATH}/portal`; }} />}
        />
        <Route path="/portal/analytics" component={MerchantAnalytics} />

        {/* These /portal/* pages were a deliberately minimal, view-only MVP
            duplicating the richer pages below (which have real editing:
            CSV import, invoice send/markPaid, delivery receipts, broadcast
            A/B testing — see the tenant-portal cleanup pass). Redirect
            rather than remove outright, in case anything has them bookmarked. */}
        <Route path="/portal/products" component={() => <RouteRedirect to="/products" />} />
        <Route path="/portal/orders" component={() => <RouteRedirect to="/orders" />} />
        <Route path="/portal/invoices" component={() => <RouteRedirect to="/invoices" />} />
        <Route path="/portal/settings" component={() => <RouteRedirect to="/tenant-settings" />} />
        <Route path="/portal/conversations" component={() => <RouteRedirect to="/conversations" />} />
        <Route path="/portal/payments" component={() => <RouteRedirect to="/payments" />} />
        <Route path="/portal/broadcasts" component={() => <RouteRedirect to="/broadcast" />} />

        <Route path="/dashboard" component={() => <RouteRedirect to="/portal" />} />
        {/* TenantAnalytics.tsx has a platform-wide "pick any tenant" selector
            powered by tenant.list (adminProcedure) — it's a platform-admin
            tool that was misplaced here, not a tenant's own analytics.
            /portal/analytics (MerchantAnalytics, above) is the real one. */}
        <Route path="/tenant-analytics" component={() => <RouteRedirect to="/portal/analytics" />} />
        <Route path="/products" component={Products} />
        <Route path="/menu-builder" component={WhatsAppMenuHub} />
        <Route path="/inventory" component={InventoryHub} />
        <Route path="/product-images" component={() => <RouteRedirect to="/inventory" />} />
        <Route path="/visual-inventory" component={() => <RouteRedirect to="/inventory" />} />
        <Route path="/fmcg-taxonomy" component={() => <RouteRedirect to="/inventory" />} />
        <Route path="/marketplace" component={() => <RouteRedirect to="/sales-channels" />} />
        <Route path="/b2b" component={() => <RouteRedirect to="/sales-channels" />} />
        <Route path="/service-commerce" component={() => <RouteRedirect to="/sales-channels" />} />
        <Route path="/sales-channels" component={SalesChannelsHub} />
        <Route path="/medusa" component={MedusaHub} />
        <Route path="/medusa-onboarding" component={() => <RouteRedirect to="/medusa" />} />
        <Route path="/odoo-medusa-bridge" component={() => <RouteRedirect to="/odoo-erp" />} />
        <Route path="/suppliers" component={SupplierDirectory} />
        <Route path="/crm" component={Crm} />
        <Route path="/journeys" component={Journeys} />
        <Route path="/consents" component={Consents} />
        <Route path="/cod" component={CodBoard} />
        <Route path="/manufacturer-credit" component={ManufacturerCredit} />
        <Route path="/procurement" component={ProcurementHub} />
        <Route path="/credit-accounts" component={CreditAccounts} />
        <Route path="/supplier-approvals" component={SupplierApprovals} />
        <Route path="/integration-health" component={IntegrationHealth} />
        <Route path="/conversations" component={Conversations} />
        <Route path="/multi-channel" component={MultiChannelHub} />
        <Route path="/broadcast" component={BroadcastCampaigns} />
        <Route path="/templates" component={TemplateLibrary} />
        <Route path="/wa-templates" component={WaTemplates} />
        <Route path="/operator-templates" component={OperatorTemplates} />
        <Route path="/template-versions" component={TemplateVersions} />
        <Route path="/whatsapp-media" component={WhatsAppMediaPortal} />
        <Route path="/orders" component={Orders} />
        {/* === W55 ui-c === */}
        <Route path="/scheduled-payments" component={ScheduledPayments} />
        <Route path="/recurring-rules" component={RecurringRules} />
        <Route path="/approvals" component={ApprovalsInbox} />
        <Route path="/escalations" component={EscalationInbox} />
        {/* /riders intentionally not routed - see the Riders import comment above */}
        <Route path="/inventory-depth" component={InventoryDepth} />
        <Route path="/buyer-credit" component={BuyerCredit} />
        {/* === W57 risk-shield === */}
        <Route path="/credit-insurance" component={CreditInsurance} />
        {/* === W56 credit === */}
        <Route path="/credit-scores" component={CreditScores} />
        <Route path="/bureau" component={Bureau} />
        {/* === END W56 credit === */}
        <Route path="/returns" component={ReturnsExchanges} />
        {/* === END W55 ui-c === */}
        <Route path="/orders/:orderNumber" component={OrderTimeline} />
        <Route path="/disputes" component={DisputeManagement} />
        <Route path="/payments" component={Payments} />
        <Route path="/escrow" component={MerchantEscrow} />
        <Route path="/revenue" component={MerchantRevenue} />
        <Route path="/invoices" component={Invoices} />
        <Route path="/mobile-money" component={MobileMoneyPortal} />
        <Route path="/analytics-bi" component={AnalyticsBIDashboard} />
        <Route path="/integrations" component={IntegrationHub} />
        <Route path="/twenty-crm" component={TwentyCRM} />
        <Route path="/odoo-erp" component={OdooHub} />
        <Route path="/wa-menu-builder" component={() => <RouteRedirect to="/menu-builder" />} />
        <Route path="/onboarding-wizard" component={TenantOnboardingWizard} />
        <Route path="/onboarding-copilot" component={OnboardingCopilot} />
        <Route path="/integration-settings" component={IntegrationsSettings} />
        <Route path="/tenant-settings" component={TenantSettings} />
        <Route path="/discover" component={DiscoverNearby} />
        <Route path="/settings/discovery" component={MerchantGeoSettings} />
        {/* === W27 storefront-i18n === */}
        <Route path="/shop/:slug/*?" component={Shop} />
        <Route path="/settings/storefront" component={StorefrontSettings} />
        <Route path="/catalog-ai-drafts" component={CatalogAIDrafts} />
        <Route path="/credit" component={CreditDashboard} />
        <Route path="/delivery" component={DeliveryHub} />
        <Route path="/group-deals" component={GroupDeals} />
        <Route path="/insurance" component={InsurancePolicies} />
        <Route path="/loyalty" component={LoyaltyConfig} />
        <Route path="/reviews" component={ReviewsModeration} />
        <Route path="/savings-circles" component={SavingsCircles} />
        <Route path="/vouchers" component={VoucherPrograms} />
        <Route path="/wholesale" component={WholesaleMarketplace} />
        <Route path="/settings/medusa-storefront" component={MedusaStorefrontSettings} />
        <Route path="/portal/bookkeeping" component={PortalBookkeeping} />
        <Route path="/portal/odoo" component={PortalOdooSettings} />
        {/* === W55 ui-a === */}
        <Route path="/events" component={EventsHub} />
        <Route path="/membership-plans" component={MembershipPlans} />
        <Route path="/gift-cards" component={GiftCards} />
        <Route path="/subscription-plans" component={SubscriptionPlans} />
        {/* === W55 ui-b === */}
        <Route path="/finance/documents" component={DocumentsHub} />
        <Route path="/finance/vendor-bills" component={VendorBills} />
        <Route path="/finance/ar-invoices" component={ArInvoices} />
        <Route path="/finance/tax-statements" component={TaxStatements} />
        <Route path="/finance/fx-payouts" component={FxPayouts} />
        <Route path="/finance/cashflow" component={Cashflow} />
        {/* === END W55 ui-b === */}

        <Route path="/404" component={NotFound} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

// Public/token-based routes render without the auth wall: customers,
// suppliers, and dispute counterparties reach these via a shared link and
// are never expected to have a OAK account. The server
// enforces access via the token itself, not session auth.
const PUBLIC_PREFIXES = ["/track/", "/evidence/", "/sla-extension/", "/shop/"];

const ONBOARDING_PATH = "/onboarding-wizard";
// The resume-and-go-live wizard (reads onboardingProgress, runs validate +
// activate). A chat-handoff merchant already HAS a draft tenant, so they go
// here to finish — not to /onboarding-wizard, which CREATES a tenant.
const WEB_RESUME_PATH = "/portal/setup";

// Generic client-side redirect for retired routes — /dashboard
// (client/src/pages/Dashboard.tsx showed a platform-wide "Active Tenants"
// stat plus two charts hardcoded to static demo arrays, never real for any
// tenant) and the /portal/* pages that duplicated a richer page elsewhere
// (see the route table above for which page replaced which).
function RouteRedirect({ to }: { to: string }) {
  const [, navigate] = useLocation();
  useEffect(() => { navigate(to, { replace: true }); }, [to, navigate]);
  return null;
}

// A freshly-registered user has no tenant yet (users.tenantId is null until
// onboarding.start creates one for them). Left alone, every tenant-scoped
// page here would just silently show empty/wrong data instead of routing
// them to the one flow that actually creates their tenant. Platform admins
// are tenant-less by design, so they're exempt.
function OnboardingGate({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [location, navigate] = useLocation();

  // Brand-new users have no tenant yet (users.tenantId is null until
  // onboarding.start creates one) — route to the tenant-CREATING wizard.
  const noTenant = !!user && user.role !== "admin" && !user.tenantId;

  // Merchants who began onboarding over WhatsApp/Telegram already HAVE a draft
  // tenant (handoffToWeb created it), so they fall through the no-tenant check.
  // Route them to the resume-and-go-live wizard — but ONLY on the positive
  // webHandoffPending marker, never merely on "status !== live": existing
  // active-but-not-live tenants (seed/demo/legacy) must never be trapped.
  // FAIL-OPEN: the query runs only when there's a tenant to query for, and we
  // redirect only on a definitive success carrying the marker — any loading,
  // error, or unknown state lets the user straight through to their dashboard.
  const canFinishOnboarding = !!user && user.role !== "admin" && !!user.tenantId;
  const progress = trpc.onboardingProgress.getProgress.useQuery(undefined, {
    enabled: canFinishOnboarding,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const canonical = progress.data?.canonical;
  const needsWebResume =
    canFinishOnboarding &&
    progress.isSuccess &&
    canonical?.webHandoffPending === true &&
    canonical?.status !== "live";

  // noTenant and needsWebResume are mutually exclusive (one needs !tenantId,
  // the other needs tenantId), so at most one target is ever set.
  const target = noTenant ? ONBOARDING_PATH : needsWebResume ? WEB_RESUME_PATH : null;

  useEffect(() => {
    if (target && location !== target) {
      navigate(target);
    }
  }, [target, location, navigate]);

  if (target && location !== target) return null;
  return <>{children}</>;
}

// Must run INSIDE <WouterRouter> and use its useLocation() (not a plain
// window.location.pathname read) so this re-evaluates on every client-side
// navigation. A plain read only reflects the path at App()'s own mount —
// clicking a button that calls navigate() (e.g. Home's "Go to Dashboard")
// never re-renders App() itself, so a stale read would keep showing
// whichever branch matched the ORIGINAL page (e.g. "/", public) even after
// wouter has silently swapped the visible route to something protected,
// skipping AuthGate/OnboardingGate entirely.
function AppRoutes() {
  const [location] = useLocation();
  const isPublicPath = location === "/" || PUBLIC_PREFIXES.some(p => location.startsWith(p));

  return isPublicPath ? (
    <Router />
  ) : (
    <AuthGate allow={() => true}>
      <OnboardingGate>
        <Router />
      </OnboardingGate>
    </AuthGate>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light">
        <TooltipProvider>
          <Toaster />
          {/* === W65 conversational === Cmd+K universal NL command bar */}
          <CommandBar />
          <WouterRouter base={BASE_PATH}>
            <AppRoutes />
          </WouterRouter>
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
