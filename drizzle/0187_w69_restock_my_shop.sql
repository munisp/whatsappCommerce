-- === W69 event-restock-voice === Feature 2: Restock-my-Shop
-- No new tables — reuses purchase_orders, po_items, credit_accounts, credit_ledger,
-- goal_basket_sessions. The restock session state values (restock_draft,
-- restock_composed, restock_confirmed) are stored as strings in the existing
-- state column (backward-compatible, no ALTER needed).
-- This migration is a no-op schema change; kept in the chain for traceability.
SELECT 1;
