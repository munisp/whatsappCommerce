import { z } from "zod";
import { router, protectedProcedure, adminProcedure, assertTenantAccess } from "../_core/trpc";
// === W34 otel-core === traceparent propagation to the KYC sidecar.
import { injectTraceHeaders } from "../_core/telemetry";
import { TRPCError } from "@trpc/server";
import { getDb } from "../db";
import { kycApplications, kycDocuments, livenessChecks } from "../../drizzle/schema";
import type { KycApplication } from "../../drizzle/schema";
import { eq, desc, and, inArray, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { storagePut } from "../storage";
import { runKybChecks, type KybCheckResult } from "../services/compliance";
import { writeAuditLog } from "./audit";
import { missingScreeningFields, listInWords } from "../../shared/kybScreening";
import { queueKycDocumentVerification, isFlagged } from "../services/kycDocumentVerification";
// === W46 kyc === TEN-6 (expiry stamping at approval) + TEN-7 (appeals).
import { kycExpiresAt, computeRiskTier, KYC_VALIDITY_DAYS } from "../services/kycExpiry";

// ── A3-F01: KYB screening wiring ─────────────────────────────────────────────
// runKybChecks (registry verification + sanctions) was dead code; it is now
// wired into the KYB lifecycle below. Screening is SKIPPED (legacy behavior)
// only when the registry provider is disabled AND no SANCTIONS_LIST_URL is
// configured. When screening runs, review approval fails closed on `reject`
// or on a degraded sanctions result.
const KYB_NOTE_RE = /\[kyb-screen\] recommendation=(auto_approve|manual_review|reject)/;

/**
 * W30 (V2#10): screening is DEFAULT ON. It can only be skipped with an
 * explicit KYB_SCREENING_DISABLED=true, and only outside production-like
 * environments — in prod the flag is ignored and screening always runs
 * (fail closed). The legacy provider-gated default (screening off unless
 * COMPLIANCE_REGISTRY_PROVIDER/SANCTIONS_LIST_URL was set) left the default
 * deployment completely unscreened.
 */
function kybScreeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const disabled = (env.KYB_SCREENING_DISABLED ?? "").trim().toLowerCase() === "true";
  const nodeEnv = env.NODE_ENV;
  const prod = nodeEnv !== "development" && nodeEnv !== "test"; // fail closed on unset
  if (disabled && !prod) return false;
  return true;
}

async function runKybScreenFor(app: {
  businessName?: string | null;
  businessRegistrationNumber?: string | null;
  businessCountry?: string | null;
  uboName?: string | null;
  uboDob?: string | null;
  pepDeclared?: boolean | null;
}): Promise<KybCheckResult | null> {
  if (!kybScreeningEnabled()) return null;
  if (!app.businessName || !app.businessRegistrationNumber || !app.businessCountry) return null;
  return runKybChecks({
    businessName: app.businessName,
    registrationNumber: app.businessRegistrationNumber,
    country: app.businessCountry,
    // W40 TEN-8: UBO screened through the SAME fail-closed sanctions path.
    ubo: app.uboName
      ? { name: app.uboName, dob: app.uboDob ?? null, pepDeclared: app.pepDeclared ?? false }
      : null,
  });
}

/** W40 TEN-8: exported for the periodic re-screen sweep (kycPrivacy service). */
export { runKybScreenFor, kybScreeningEnabled, KYB_NOTE_RE };

function kybNote(result: KybCheckResult): string {
  return `[kyb-screen] recommendation=${result.recommendation} at ${new Date().toISOString()} — ${result.reasons.join("; ")}`;
}

const KYC_SERVICE_URL = process.env.KYC_SERVICE_URL ?? "http://localhost:8001";
// The deployment provides KYC_SERVICE_API_KEY (env.ts refuses the old insecure default); this used to read only
// KYC_INTERNAL_API_KEY and so sent "dev-kyc-key".
const KYC_API_KEY = process.env.KYC_SERVICE_API_KEY ?? process.env.KYC_INTERNAL_API_KEY ?? "";

async function callKycService(path: string, options: RequestInit = {}) {
  const res = await fetch(`${KYC_SERVICE_URL}${path}`, {
    ...options,
    // === W34 otel-core === traceparent propagation to kyc-verifier.
    headers: injectTraceHeaders({
      "x-api-key": KYC_API_KEY,
      ...((options.headers ?? {}) as Record<string, string>),
    }),
  });
  if (!res.ok) throw new Error(`KYC service error: ${res.status}`);
  return res.json();
}

export const kycRouter = router({
  // Get or create a KYC/KYB application for a tenant
  getOrCreateApplication: protectedProcedure
    .input(z.object({
      tenantId: z.string(),
      type: z.enum(["kyc", "kyb"]).default("kyb"),
    }))
    .mutation(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");

      const [existing] = await db.select().from(kycApplications)
        .where(and(
          eq(kycApplications.tenantId, input.tenantId),
          eq(kycApplications.type, input.type),
        ))
        .orderBy(desc(kycApplications.createdAt))
        .limit(1);

      if (existing && !["rejected", "expired"].includes(existing.status)) {
        return existing;
      }

      // === W47 merchant === ONB-M-13: consistent appeal policy — appeal
      // XOR new application. A REJECTED application must go through the
      // (once-only, 4-eyes) appeal path; starting a fresh application to
      // route around the appeal rule is no longer possible. Expired
      // applications re-open freely (re-verification flow).
      if (existing && existing.status === "rejected") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Your application was rejected. Use kyc.appeal to request a re-review of the existing application instead of starting over.",
        });
      }
      // === END W47 merchant ===

      const id = randomUUID();
      await db.insert(kycApplications).values({
        id,
        tenantId: input.tenantId,
        type: input.type,
        status: "not_started",
      });
      const [created] = await db.select().from(kycApplications).where(eq(kycApplications.id, id));
      return created;
    }),

  // Get application with documents and liveness
  getApplication: protectedProcedure
    .input(z.object({ applicationId: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return null;
      const [app] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);
      if (!app) return null;
      // Ownership: the application belongs to a tenant the caller may access.
      assertTenantAccess(ctx.user, app.tenantId);
      const docs = await db.select().from(kycDocuments)
        .where(eq(kycDocuments.applicationId, input.applicationId))
        .orderBy(desc(kycDocuments.createdAt));
      const [liveness] = await db.select().from(livenessChecks)
        .where(eq(livenessChecks.applicationId, input.applicationId))
        .orderBy(desc(livenessChecks.createdAt)).limit(1);
      return { ...app, documents: docs, liveness: liveness ?? null };
    }),

  // Update application business info
  updateApplication: protectedProcedure
    .input(z.object({
      applicationId: z.string(),
      applicantName: z.string().optional(),
      applicantEmail: z.string().email().optional(),
      applicantPhone: z.string().optional(),
      businessName: z.string().optional(),
      businessRegistrationNumber: z.string().optional(),
      businessCountry: z.string().optional(),
      businessType: z.string().optional(),
      // === W40 TEN-8: UBO/PEP capture (screened fail-closed) ===
      uboName: z.string().max(255).optional(),
      uboDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      pepDeclared: z.boolean().optional(),
      // === END W40 ===
      // === W33 tax-statements: OPTIONAL supplier tax capture ===
      taxId: z.string().max(64).optional(),
      taxIdType: z.enum(["tin", "vat", "cac", "nin", "other"]).optional(),
      // === END W33 tax-statements ===
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      const [app] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "KYC application not found" });
      assertTenantAccess(ctx.user, app.tenantId);
      // W33: taxId/taxIdType are capture-only inputs, NOT kyc_applications columns.
      const { applicationId, taxId: _taxId, taxIdType: _taxIdType, ...data } = input;
      await db.update(kycApplications)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(kycApplications.id, applicationId));

      // A3-F01: re-run KYB screening when business identity fields change and
      // persist the advisory recommendation into reviewNotes for reviewers.
      const merged = { ...app, ...data };
      let screenNote: string | null = null;
      try {
        const kyb = await runKybScreenFor(merged);
        if (kyb) {
          screenNote = kybNote(kyb);
          const prior = (app.reviewNotes ?? "").split("\n").filter((l) => !KYB_NOTE_RE.test(l));
          await db.update(kycApplications)
            .set({ reviewNotes: [...prior, screenNote].filter(Boolean).join("\n"), lastScreenedAt: new Date(), updatedAt: new Date() })
            .where(eq(kycApplications.id, applicationId));
        }
      } catch (err) {
        // Advisory pre-fill only; never block the merchant's draft save.
        console.error("[kyc.updateApplication] KYB screening failed:", err);
      }
      // === W33 tax-statements: OPTIONAL capture — a supplier tenant that
      // fills its tax identity during KYB gets a supplier_tax_profiles row
      // (keyed to its own tenant id) so annual statements can label it.
      // Advisory: capture failure never blocks the draft save.
      let taxProfileCaptured = false;
      if (input.taxId || input.taxIdType) {
        try {
          const { upsertSupplierTaxProfile } = await import("../services/supplierTaxStatements");
          await upsertSupplierTaxProfile(db, {
            tenantId: app.tenantId,
            supplierTenantId: app.tenantId,
            vendorName: merged.businessName ?? app.businessName ?? app.tenantId,
            taxId: input.taxId ?? null,
            taxIdType: input.taxIdType ?? null,
            countryCode: merged.businessCountry ?? null,
            actor: String(ctx.user.id),
          });
          taxProfileCaptured = true;
        } catch (capErr) {
          console.error("[kyc.updateApplication] W33 tax-profile capture failed:", capErr);
        }
      }
      // === END W33 tax-statements ===
      return { ok: true, kybScreen: screenNote, taxProfileCaptured };
    }),

  // Submit application for review
  submit: protectedProcedure
    .input(z.object({ applicationId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      const [app] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "KYC application not found" });
      assertTenantAccess(ctx.user, app.tenantId);
      // A3-F01: a persisted reject recommendation blocks submission.
      const kybRec = KYB_NOTE_RE.exec(app.reviewNotes ?? "")?.[1];
      if (kybRec === "reject") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Cannot submit: KYB screening returned a reject recommendation. Contact support.",
        });
      }
      // Screening needs these to run, and approval fails closed without screening: an application submitted
      // without them could never be approved (it sat in the review queue answering every Approve with a 412).
      const missing = missingScreeningFields(app);
      if (missing.length > 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Add your ${listInWords(missing)} and save your details before submitting.`,
        });
      }
      // === W46 privacy-consent (TEN-22): stamp the review-queue SLA at
      // submit — the kyb-sla-sweep cron escalates + records breaches. ===
      const submittedAt = new Date();
      const { kybSlaDueAt } = await import("../services/kybSla");
      await db.update(kycApplications)
        .set({ status: "pending", submittedAt, slaDueAt: kybSlaDueAt(submittedAt), updatedAt: submittedAt })
        .where(eq(kycApplications.id, input.applicationId));
      // === END W46 privacy-consent ===
      return { ok: true };
    }),

  // Upload a document and send it to the KYC microservice for OCR/VLM processing
  uploadDocument: protectedProcedure
    .input(z.object({
      applicationId: z.string(),
      documentType: z.enum(["national_id", "passport", "drivers_license", "residence_permit", "utility_bill", "bank_statement", "business_registration", "certificate_of_incorporation", "tax_certificate", "directors_id"]),
      fileBase64: z.string(), // base64-encoded file content
      mimeType: z.string().default("image/jpeg"),
      fileName: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      // Ownership: resolve the application and require tenant access before
      // storing anything; also gives us the real tenantId for the document row.
      const [app] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "KYC application not found" });
      assertTenantAccess(ctx.user, app.tenantId);
      // 1. Store file in S3
      const buffer = Buffer.from(input.fileBase64, "base64");
      // Business documents: a real PDF or photo, under 10 MB. The file's own
      // bytes decide its type, not the type the browser claimed.
      if (buffer.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "That file is empty. Choose the document again." });
      }
      if (buffer.length > 10 * 1024 * 1024) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "That file is over 10 MB. Upload a smaller scan or photo." });
      }
      const { sniffMime } = await import("../services/storageSecurity");
      const KYB_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
      const sniffed = sniffMime(buffer.subarray(0, 64));
      if (!sniffed || !KYB_TYPES.includes(sniffed)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Upload a PDF, JPG, PNG or WebP file." });
      }
      input.mimeType = sniffed;
      const key = `kyc/${input.applicationId}/${input.documentType}-${Date.now()}`;
      const { url: fileUrl } = await storagePut(key, buffer, input.mimeType);
      // 2. Save document record
      const docId = randomUUID();
      await db.insert(kycDocuments).values({
        id: docId,
        applicationId: input.applicationId,
        tenantId: app.tenantId,
        documentType: input.documentType,
        fileUrl,
        fileKey: key,
        mimeType: input.mimeType,
        fileName: input.fileName,
        createdAt: new Date(),
      });
      // 3. Automated check (OCR + vision model) in the background: it takes minutes on CPU. The document stays
      // pending until a verdict is stored; see services/kycDocumentVerification.ts.
      queueKycDocumentVerification(docId);
      const serviceResult = { queued: true };
      return { ok: true, documentId: docId, fileUrl, serviceResult };
    }),

  // Admin: list all applications
  listAll: adminProcedure
    .input(z.object({ status: z.string().optional(), limit: z.number().default(50) }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      const conditions = input.status
        ? [eq(kycApplications.status, input.status as KycApplication["status"])]
        : [];
      return db.select().from(kycApplications)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(kycApplications.createdAt))
        .limit(input.limit);
    }),

  // Admin: (re)queue the automated check for an application's unchecked documents — e.g. ones uploaded while the
  // verifier was down. Returns how many were queued; results arrive in the background.
  checkDocuments: adminProcedure
    .input(z.object({ applicationId: z.string() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      const docs = await db.select().from(kycDocuments).where(eq(kycDocuments.applicationId, input.applicationId));
      const queued = docs.filter((d) => !d.processedAt && !d.erasedAt && d.fileKey).filter((d) => queueKycDocumentVerification(d.id)).length;
      return { queued };
    }),

  // Admin: review application
  review: adminProcedure
    .input(z.object({
      applicationId: z.string(),
      decision: z.enum(["approved", "rejected", "resubmit_required"]),
      notes: z.string().optional(),
      rejectionReason: z.string().optional(),
      // W12.1 fail-closed gate: approving while documents are still
      // pending/processing requires this EXPLICIT waiver. The waiver is
      // recorded on each affected document (verificationNotes) and in
      // reviewNotes so the audit trail shows who waived and when.
      waivePendingDocuments: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      const reviewer = ctx.user.name ?? ctx.user.email ?? "admin";

      // ── Document-verification gate (W12.1, fail closed) ─────────────────
      // An application may not reach 'approved' while any of its documents is
      // still awaiting OCR/VLM verification (processedAt unset = pending /
      // processing). Approving anyway requires the admin's explicit waiver,
      // which is recorded per document.
      let reviewNotes = input.notes;
      let screenedNow = false; // W40 TEN-8: did approval screening run?
      if (input.decision === "approved") {
        // ── KYB screening gate (A3-F01, fail closed) ──────────────────────
        // Approval is blocked when screening says reject, when the sanctions
        // list is degraded, or when screening errors — never auto-pass.
        const [app] = await db.select().from(kycApplications)
          .where(eq(kycApplications.id, input.applicationId)).limit(1);
        if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "KYC application not found" });
        if (KYB_NOTE_RE.exec(app.reviewNotes ?? "")?.[1] === "reject") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Cannot approve: KYB screening recommendation is reject.",
          });
        }
        // Screening can't run on an application without these (runKybScreenFor returns null), which used to surface
        // as "screening unavailable" — wrong, and no help to the reviewer. Name what's missing and the way forward.
        const missing = missingScreeningFields(app);
        if (kybScreeningEnabled() && missing.length > 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Cannot approve: the application has no ${listInWords(missing)}, so screening can't run. ` +
              `Choose "Request resubmission" and ask the merchant to add ${missing.length > 1 ? "them" : "it"}.`,
          });
        }
        // Registration number optional for now (2026-12-08): without one there is nothing to screen against the
        // registry, so screening is skipped and recorded on the application instead of refusing every approval.
        const noRegNumber = !String(app.businessRegistrationNumber ?? "").trim();
        if (noRegNumber) {
          reviewNotes = [reviewNotes, "[kyb-screen] skipped: no registration number given (optional since 2026-12-08)"].filter(Boolean).join("\n");
        }
        if (kybScreeningEnabled() && !noRegNumber) {
          let kyb: KybCheckResult | null = null;
          try {
            kyb = await runKybScreenFor(app);
            screenedNow = kyb != null;
          } catch (err) {
            console.error("[kyc.review] KYB screening error (fail-closed):", err);
          }
          if (!kyb) console.error(`[kyc.review] approval of ${input.applicationId} refused: screening returned no result (fail-closed)`);
          else if (kyb.recommendation === "reject" || kyb.sanctions.degraded) {
            console.warn(`[kyc.review] approval of ${input.applicationId} refused: ${kyb.recommendation}${kyb.sanctions.degraded ? " (sanctions list degraded)" : ""}`);
          }
          if (!kyb || kyb.recommendation === "reject" || kyb.sanctions.degraded) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: kyb
                ? `Cannot approve: KYB screening requires manual resolution (${kyb.reasons.join("; ")})`
                : "Cannot approve: KYB screening unavailable (fail-closed).",
            });
          }
        }
        const docs = await db.select().from(kycDocuments)
          .where(eq(kycDocuments.applicationId, input.applicationId));
        // Unchecked documents, and documents the automated check flagged (not authentic, or tampered), both need
        // the admin's explicit waiver: a flagged document is no more verified than an unchecked one.
        const pendingDocs = docs.filter((d) => !d.processedAt || isFlagged(d));
        if (pendingDocs.length > 0) {
          if (!input.waivePendingDocuments) {
            const flagged = pendingDocs.filter((d) => d.processedAt).length;
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                `Cannot approve: ${pendingDocs.length} document(s) not verified ` +
                `(${pendingDocs.map((d) => d.documentType + (d.processedAt ? " — flagged" : " — not checked yet")).join(", ")}). ` +
                (flagged ? "Look at the flagged documents yourself, then " : "Wait for the automated check, or ") +
                "approve with the waiver.",
            });
          }
          const waiverNote =
            `[doc-waiver] verification waived by admin ${reviewer} at ${new Date().toISOString()}`;
          // === W48 PERF-API-13 (api-db): one UPDATE ... IN (...) instead of
          // a per-document round-trip; concat_ws matches the prior
          // [notes, waiver].filter(Boolean).join("\n") semantics. ===
          if (pendingDocs.length > 0) {
            await db.update(kycDocuments)
              .set({ verificationNotes: sql`concat_ws(chr(10), ${kycDocuments.verificationNotes}, ${waiverNote}::text)` })
              .where(inArray(kycDocuments.id, pendingDocs.map((d) => d.id)));
          }
          reviewNotes = [reviewNotes, waiverNote].filter(Boolean).join("\n");
        }
      }

      // W40 (TEN-4): capture before-state for the admin audit row.
      const [beforeApp] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);

      // === W46 kyc === TEN-7 (4-eyes): an APPEALED application must be
      // adjudicated by a DIFFERENT reviewer than the one who rejected it.
      // === W47 merchant === ONB-M-13: compare STABLE user ids (stored on
      // the review) — display-name string equality was defeated by two
      // admins sharing a name. Legacy rows without reviewedByUserId fall
      // back to the name comparison.
      if (beforeApp?.status === "appealed") {
        const originalId = (beforeApp as any).reviewedByUserId as number | null | undefined;
        const original = beforeApp.reviewedBy;
        const sameReviewer = originalId != null
          ? originalId === ctx.user.id
          : Boolean(original && original === reviewer);
        if (sameReviewer) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Appealed applications must be reviewed by a different admin than the original reviewer (4-eyes rule).",
          });
        }
      }
      // === END W46/W47 ===
      // === W46 kyc === TEN-6: stamp expiresAt at approval per risk tier.
      const approvedNow = input.decision === "approved" ? new Date() : undefined;
      const expiresAt = approvedNow
        ? kycExpiresAt(beforeApp ?? {}, approvedNow)
        : undefined;

      await db.update(kycApplications).set({
        status: input.decision,
        reviewedBy: reviewer,
        // === W47 merchant === ONB-M-13: stable reviewer identity (mig 0163).
        reviewedByUserId: ctx.user.id,
        // === END W47 merchant ===
        reviewNotes,
        rejectionReason: input.rejectionReason,
        // W40 TEN-8: journal the screening timestamp when approval screening ran.
        ...(screenedNow ? { lastScreenedAt: new Date() } : {}),
        reviewedAt: new Date(),
        approvedAt: approvedNow,
        // === W46 kyc === TEN-6/TEN-7 additive stamps.
        ...(expiresAt ? { expiresAt } : {}),
        ...(beforeApp?.status === "appealed" ? { appealReviewedBy: reviewer } : {}),
        // === END W46 kyc ===
        updatedAt: new Date(),
      }).where(eq(kycApplications.id, input.applicationId));
      // W40 (TEN-4): cross-tenant KYC adjudication is admin-audited.
      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "kyc.review",
        entityType: "kyc_application",
        entityId: input.applicationId,
        tenantId: beforeApp?.tenantId ?? null,
        summary: `KYC application ${input.applicationId} (${beforeApp?.businessName ?? "unknown"}) reviewed: ${beforeApp?.status ?? "?"} → ${input.decision}${input.waivePendingDocuments ? " (pending-doc waiver)" : ""}${beforeApp?.status === "appealed" ? ` (appeal re-review by ${reviewer}; original reviewer ${beforeApp.reviewedBy ?? "?"})` : ""}${expiresAt ? ` (expires ${expiresAt.toISOString()}, tier=${computeRiskTier(beforeApp ?? {})}, validity ${KYC_VALIDITY_DAYS[computeRiskTier(beforeApp ?? {})]}d)` : ""}`,
        before: beforeApp ? { status: beforeApp.status, reviewedBy: beforeApp.reviewedBy ?? null } : null,
        after: { status: input.decision, reviewedBy: reviewer },
      });
      // === W47 merchant === ONB-M-8: rejecting a LIVE tenant's KYB no
      // longer leaves them trading silently — stamp the re-verification
      // grace window (settings.onboarding.kybRestrictedAt), audit it and
      // notify the merchant over WhatsApp. After KYB_GRACE_DAYS without a
      // new approval, order intake stops (payouts of earned funds are NOT
      // blocked). Approval of a re-verification clears the window below.
      if (beforeApp?.tenantId) {
        const { applyKybRestriction, clearKybRestriction } = await import("../services/onboardingLifecycle");
        if (input.decision === "rejected") {
          await applyKybRestriction(db, beforeApp.tenantId, "rejected").catch((e: any) =>
            console.error("[kyc.review] kyb restriction stamp failed:", e?.message));
        } else if (input.decision === "approved") {
          await clearKybRestriction(db, beforeApp.tenantId).catch((e: any) =>
            console.error("[kyc.review] kyb restriction clear failed:", e?.message));
        }
      }
      // === END W47 merchant ===
      // === W57 risk-shield === identity-graph populate hook at KYC
      // verification: phone/email (+BVN/NIN from verified document
      // extraction when present — hashed, NEVER raw) then the multi-account
      // default check. FAIL-OPEN: never blocks the KYC decision.
      if (input.decision === "approved" && beforeApp?.tenantId) {
        try {
          const { kycDocuments } = await import("../../drizzle/schema");
          const docs = await db.select({ extractedData: kycDocuments.extractedData })
            .from(kycDocuments)
            .where(eq(kycDocuments.applicationId, input.applicationId))
            .limit(10);
          let bvn: string | null = null;
          let nin: string | null = null;
          for (const d of docs) {
            const x = (d.extractedData ?? {}) as any;
            if (!bvn && typeof x.bvn === "string") bvn = x.bvn;
            if (!nin && typeof x.nin === "string") nin = x.nin;
          }
          const ig = await import("../services/identityGraph");
          const subjectType = beforeApp.type === "kyc" ? "buyer" : "merchant";
          const subjectId = beforeApp.type === "kyc"
            ? (beforeApp.applicantPhone ?? beforeApp.applicantEmail ?? input.applicationId)
            : beforeApp.tenantId;
          await ig.recordSignupIdentity(db as any, {
            tenantId: beforeApp.tenantId,
            subjectType: subjectType as any,
            subjectId,
            phone: beforeApp.applicantPhone,
            email: beforeApp.applicantEmail,
            bvn,
            nin,
          });
        } catch (e: any) {
          console.warn("[kyc.review] identity-graph populate failed (fail-open):", e?.message);
        }
      }
      // === END W57 risk-shield ===
      return { ok: true };
    }),

  // === W46 kyc === TEN-7: merchant appeal of a rejected application.
  // Moves status rejected → appealed (guarded flip: only a rejected
  // application can be appealed, exactly once); the re-review must then be
  // performed by a DIFFERENT admin (enforced in `review` above) and BOTH
  // decisions carry audit rows (kyc.review + kyc.appeal here).
  appeal: protectedProcedure
    .input(z.object({
      applicationId: z.string(),
      reason: z.string().min(10).max(2000),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      const [app] = await db.select().from(kycApplications)
        .where(eq(kycApplications.id, input.applicationId)).limit(1);
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "KYC application not found" });
      assertTenantAccess(ctx.user, app.tenantId);
      const now = new Date();
      const flipped = await db.update(kycApplications)
        .set({
          status: "appealed",
          appealedAt: now,
          appealReason: input.reason,
          appealReviewedBy: null,
          updatedAt: now,
        })
        .where(and(
          eq(kycApplications.id, input.applicationId),
          eq(kycApplications.status, "rejected"), // claim-first: exactly once
        ))
        .returning({ id: kycApplications.id });
      if (!flipped.length) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Only a rejected application can be appealed (current status: ${app.status})`,
        });
      }
      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "kyc.appeal",
        entityType: "kyc_application",
        entityId: input.applicationId,
        tenantId: app.tenantId,
        summary: `KYC application ${input.applicationId} appealed by tenant ${app.tenantId}; original reviewer ${app.reviewedBy ?? "?"}; reason: ${input.reason.slice(0, 200)}`,
        before: { status: app.status, reviewedBy: app.reviewedBy ?? null, rejectionReason: app.rejectionReason ?? null },
        after: { status: "appealed", appealReason: input.reason },
      });
      return { ok: true, status: "appealed" as const };
    }),
  // === END W46 kyc ===

  // Create liveness session via KYC Python service
  createLivenessSession: protectedProcedure
    .input(z.object({ applicationId: z.string(), tenantId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new Error("Database unavailable");
      try {
        const session = await callKycService("/liveness/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            application_id: input.applicationId,
            tenant_id: input.tenantId,
          }),
        });
        // Store session reference
        await db.insert(livenessChecks).values({
          id: randomUUID(),
          applicationId: input.applicationId,
          tenantId: input.tenantId,
          status: "in_progress",
          sessionToken: session.session_id,
          challengeType: session.challenge?.type,
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + 300_000),
        });
        return session;
      } catch (err) {
        // KYC liveness service unavailable — create a manual review session
        console.warn("[KYC] Liveness service unavailable, creating manual review session:", err);
        const fallbackSessionId = randomUUID();
        await db.insert(livenessChecks).values({
          id: randomUUID(),
          applicationId: input.applicationId,
          tenantId: input.tenantId,
          status: "in_progress",
          sessionToken: fallbackSessionId,
          challengeType: "manual_review",
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000), // 24h for manual review
        });
        return {
          session_id: fallbackSessionId,
          challenge: {
            type: "manual_review",
            instruction: "Automated liveness verification is temporarily unavailable. Our compliance team will review your documents manually within 24 hours.",
            required_frames: 0,
          },
          expires_in: 86400,
          manual_review: true,
          service_unavailable: true,
        };
      }
    }),

  // Get KYC stats for dashboard
  stats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return { total: 0, pending: 0, approved: 0, rejected: 0, underReview: 0 };
    const apps = await db.select().from(kycApplications);
    return {
      total: apps.length,
      pending: apps.filter(a => a.status === "pending").length,
      approved: apps.filter(a => a.status === "approved").length,
      rejected: apps.filter(a => a.status === "rejected").length,
      underReview: apps.filter(a => a.status === "under_review").length,
    };
  }),
});
