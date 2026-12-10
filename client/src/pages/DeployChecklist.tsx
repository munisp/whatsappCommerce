import { useState } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CheckCircle2, Circle, ExternalLink, Terminal, AlertTriangle, Rocket } from "lucide-react";
import { cn } from "@/lib/utils";

type CheckItem = {
  id: string;
  category: string;
  title: string;
  description: string;
  command?: string;
  link?: string;
  required: boolean;
};

function buildChecklist(origin: string): CheckItem[] {
  // W30 (V3#3/#20): every /api/scheduled/* route requires a cron JWT
  // (server/_core/sdk.ts). The shipped scheduler (services/scheduler, compose
  // service `scheduler`, or k8s/cron-scheduler.yaml CronJobs) covers ALL
  // routes automatically — prefer it. The crontab entries below mint a
  // short-lived token per invocation via the scheduler's --print-token mode;
  // CRON_JWT must be set in the environment that runs them.
  const cron = (schedule: string, path: string) =>
    `(crontab -l 2>/dev/null; echo '${schedule} curl -fsS -X POST -H "Authorization: Bearer $(CRON_JWT=$CRON_JWT node /app/services/scheduler/scheduler.mjs --print-token ${path})" ${origin}${path}') | crontab -`;
  return [
  // Deployment
  { id: "publish", category: "Deployment", title: "Deploy to production", description: "Deploy the app to your hosting platform (e.g. docker-compose up -d, or your provider's deploy pipeline) and verify it is reachable.", required: true },
  { id: "domain", category: "Deployment", title: "Configure custom domain (optional)", description: "Point your custom domain at your hosting provider and update ALLOWED_ORIGINS to match.", required: false },

  // Cron jobs
  { id: "scheduler-service", category: "Scheduled Jobs", title: "Start the shipped cron scheduler (recommended)", description: "Covers ALL /api/scheduled/* routes (escrow auto-confirm, float income, loan repayment, digests, drift alerts, …) on their documented cadences with cron-JWT auth. Compose: starts automatically as the `scheduler` service. Kubernetes:", command: "kubectl apply -f k8s/cron-scheduler.yaml", required: true },
  { id: "heartbeat", category: "Scheduled Jobs", title: "Activate inventory sync cron", description: "Only needed if you are NOT running the shipped scheduler above. Authenticated 5-minute Odoo stock sync (requires CRON_JWT in the environment).", command: cron("*/5 * * * *", "/api/scheduled/inventory-sync"), required: false },
  { id: "heartbeat-escrow", category: "Scheduled Jobs", title: "Activate escrow auto-confirm cron", description: "Only needed without the shipped scheduler. Releases buyer-protection escrow holds whose confirmation window expired (money movement — must fire).", command: cron("*/10 * * * *", "/api/scheduled/escrow-auto-confirm"), required: true },
  { id: "heartbeat-ab-metrics", category: "Scheduled Jobs", title: "Activate A/B test metrics cron (ML Ops)", description: "Computes per-variant conversion rates and z-test p-values for running model A/B tests every 30 minutes.", command: cron("*/30 * * * *", "/api/scheduled/ab-test-metrics"), required: false },
  { id: "heartbeat-drift-alert", category: "Scheduled Jobs", title: "Activate drift alert cron (ML Ops)", description: "Reads drift_log.json every 6 hours and sends owner push notification when any feature PSI exceeds 0.2.", command: cron("0 */6 * * *", "/api/scheduled/drift-alert"), required: false },
  { id: "heartbeat-nightly-finetune", category: "Scheduled Jobs", title: "Activate nightly model fine-tune cron (ML Ops)", description: "Triggers the NLP fine-tune pipeline daily at 2 AM UTC to retrain on new conversation data.", command: cron("0 2 * * *", "/api/scheduled/nightly-finetune"), required: false },
  { id: "heartbeat-delivery-summary", category: "Scheduled Jobs", title: "Activate daily WhatsApp delivery summary cron", description: "Aggregates previous-day delivery rates per tenant every morning at 7 AM UTC and sends owner notification if any tenant drops below 80% delivery rate.", command: cron("0 7 * * *", "/api/scheduled/delivery-summary"), required: false },

  // Payment Gateways
  { id: "flutterwave-keys", category: "Payment Gateways", title: "Configure Flutterwave API keys", description: "The platform's Flutterwave keys and webhook secret hash live in the flutterwave secret (FLW_SECRET_KEY, FLW_WEBHOOK_SECRET). A tenant using its own account adds its keys via the Merchant Portal → Settings → Payment Gateways.", required: true },
  { id: "flutterwave-webhook", category: "Payment Gateways", title: "Register Flutterwave webhook", description: `In your Flutterwave dashboard (Settings → Webhooks), set the URL to ${origin}/api/webhooks/flutterwave and the secret hash to FLW_WEBHOOK_SECRET. This one URL serves OAK, KampusForce and VolumeOS; OAK passes the others' events on (FLW_FORWARD_TARGETS).`, command: `curl -fsS -X POST ${origin}/api/webhooks/flutterwave`, required: true },
  { id: "flutterwave-webhook", category: "Payment Gateways", title: "Register Flutterwave webhook", description: `In your Flutterwave dashboard, set the webhook URL to: ${origin}/api/webhooks/flutterwave`, required: false },
  { id: "mojaloop-config", category: "Payment Gateways", title: "Configure Mojaloop FSPIOP endpoint", description: "Set MOJALOOP_HUB_URL in Secrets (Settings → Secrets) to your Mojaloop hub base URL.", required: false },

  // WhatsApp / Meta
  { id: "meta-token", category: "WhatsApp / Meta", title: "Set Meta WhatsApp token", description: "Add WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID to Secrets for each tenant's WhatsApp Business Account.", required: true },
  { id: "meta-webhook", category: "WhatsApp / Meta", title: "Register Meta webhook", description: `In Meta Developer Console, set the webhook URL to: ${origin}/api/webhooks/whatsapp and verify with WHATSAPP_VERIFY_TOKEN.`, required: true },
  { id: "template-approval", category: "WhatsApp / Meta", title: "Submit message templates to Meta", description: "Go to Template Library and click 'Submit to Meta' for each template you want to use in campaigns.", required: true },

  // KYC / Verification
  { id: "kyc-service", category: "KYC / Verification", title: "Deploy KYC microservice", description: "Deploy services/kyc-verifier/ as a separate Docker container and set KYC_SERVICE_URL in Secrets.", command: "cd services/kyc-verifier && docker-compose up -d", required: false },
  { id: "kyc-service-url", category: "KYC / Verification", title: "Set KYC_SERVICE_URL secret", description: "After deploying the KYC service, add KYC_SERVICE_URL to Settings → Secrets.", required: false },

  // Middleware
  { id: "kafka", category: "Middleware", title: "Deploy Kafka event bus", description: "Deploy services/middleware/ stack and set KAFKA_BROKERS in Secrets for real-time message routing.", command: "cd services/middleware && docker-compose -f docker-compose.middleware.yml up -d", required: false },
  { id: "redis", category: "Middleware", title: "Set REDIS_URL secret", description: "Add REDIS_URL to Settings → Secrets for session caching and rate limiting.", required: false },
  { id: "odoo-url", category: "Middleware", title: "Set Odoo connection secrets", description: "Add ODOO_URL, ODOO_DB, ODOO_USERNAME, ODOO_PASSWORD to Settings → Secrets for ERP integration.", required: false },
  { id: "twenty-token", category: "Middleware", title: "Set Twenty CRM API token", description: "Add TWENTY_API_URL and TWENTY_API_KEY to Settings → Secrets for CRM integration.", required: false },

  // Security
  { id: "admin-role", category: "Security", title: "Promote owner to admin", description: "After first login, run this SQL to give yourself admin access.", command: "UPDATE users SET role = 'admin' WHERE open_id = 'YOUR_OPEN_ID';", required: true },
  { id: "cors", category: "Security", title: "Review CORS settings", description: "Ensure ALLOWED_ORIGINS in env is set to your production domain only.", required: false },

  // Hermes Agent Integration
  { id: "hermes-api-key", category: "Hermes Agent", title: "Set HERMES_API_KEY secret", description: "Obtain an API key from Hermes Agent Cloud (hermes-agent.com) and add HERMES_API_KEY and HERMES_AGENT_URL to Settings → Secrets.", required: false },
  { id: "hermes-hmac", category: "Hermes Agent", title: "Set PLATFORM_HMAC_SECRET", description: "Generate a 32-char random string and add it as PLATFORM_HMAC_SECRET to Settings → Secrets. Used to validate webhook calls between platform and Hermes bridge.", command: "openssl rand -hex 16", required: false },
  { id: "hermes-bridge-deploy", category: "Hermes Agent", title: "Deploy Hermes bridge + router + skills", description: "Copy .env.hermes.example to .env.hermes, fill in credentials, then start the three Hermes microservices (Go bridge, Rust router, Python skills).", command: "cp .env.hermes.example .env.hermes && docker-compose --env-file .env.hermes up -d hermes-bridge hermes-router hermes-skills", required: false },
  { id: "hermes-smtp", category: "Hermes Agent", title: "Set SMTP secrets for supplier emails", description: "Add SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD to Settings → Secrets so hermes-skills can send PO emails to suppliers.", required: false },
  ];
}

export default function DeployChecklist() {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [copied, setCopied] = useState<string | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const CHECKLIST = buildChecklist(origin);
  const CATEGORIES = Array.from(new Set(CHECKLIST.map(c => c.category)));

  const toggle = (id: string) => setChecked(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  const copyCmd = (cmd: string, id: string) => {
    navigator.clipboard.writeText(cmd);
    setCopied(id);
    setTimeout(() => setCopied(null), 2000);
  };

  const required = CHECKLIST.filter(c => c.required);
  const requiredDone = required.filter(c => checked.has(c.id)).length;
  const allDone = CHECKLIST.filter(c => checked.has(c.id)).length;
  const pct = Math.round((allDone / CHECKLIST.length) * 100);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
              <Rocket className="h-6 w-6 text-emerald-400" />
              Production Deploy Checklist
            </h1>
            <p className="text-slate-400 text-sm mt-1">
              Complete these steps before going live. Required items must be done first.
            </p>
          </div>
          <div className="text-right">
            <div className="text-3xl font-bold text-foreground">{pct}%</div>
            <div className="text-xs text-slate-400">{allDone}/{CHECKLIST.length} complete</div>
            {requiredDone < required.length && (
              <Badge className="mt-1 bg-red-600/20 text-red-400 border-red-600/30 text-xs">
                {required.length - requiredDone} required remaining
              </Badge>
            )}
            {requiredDone === required.length && (
              <Badge className="mt-1 bg-emerald-600/20 text-emerald-400 border-emerald-600/30 text-xs">
                All required done ✓
              </Badge>
            )}
          </div>
        </div>

        {/* Progress bar */}
        <div className="h-2 bg-muted rounded-full overflow-hidden">
          <div className="h-full bg-emerald-500 transition-all duration-300" style={{ width: `${pct}%` }} />
        </div>

        {CATEGORIES.map(cat => (
          <Card key={cat} className="bg-card border-border">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm text-foreground uppercase tracking-wider">{cat}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {CHECKLIST.filter(c => c.category === cat).map(item => (
                <div
                  key={item.id}
                  className={cn(
                    "flex gap-3 p-3 rounded-lg border cursor-pointer transition-colors",
                    checked.has(item.id)
                      ? "bg-emerald-900/20 border-emerald-700/40"
                      : "bg-muted/30 border-border hover:bg-muted/50",
                  )}
                  onClick={() => toggle(item.id)}
                >
                  <div className="mt-0.5 flex-shrink-0">
                    {checked.has(item.id)
                      ? <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                      : <Circle className="h-5 w-5 text-slate-500" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className={cn("text-sm font-medium", checked.has(item.id) ? "text-emerald-700 line-through" : "text-foreground")}>
                        {item.title}
                      </span>
                      {item.required && (
                        <Badge className="text-xs bg-red-600/20 text-red-400 border-red-600/30 py-0">Required</Badge>
                      )}
                    </div>
                    <p className="text-xs text-slate-400">{item.description}</p>
                    {item.command && (
                      <div className="mt-2 flex items-center gap-2">
                        <code className="flex-1 text-xs bg-card text-emerald-700 px-3 py-1.5 rounded font-mono truncate">
                          {item.command}
                        </code>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-slate-400 hover:text-white flex-shrink-0"
                          onClick={e => { e.stopPropagation(); copyCmd(item.command!, item.id); }}
                        >
                          <Terminal className="h-3 w-3 mr-1" />
                          {copied === item.id ? "Copied!" : "Copy"}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        ))}
      </div>
    </DashboardLayout>
  );
}
