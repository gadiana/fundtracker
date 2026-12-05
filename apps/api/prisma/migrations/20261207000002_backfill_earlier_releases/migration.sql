-- Cash advances liquidated before releases were recorded: the cash did leave the cash box, at the
-- latest when the request was approved. Without this, those requests look like money never spent.
INSERT INTO account_movements (academic_year_id, account_id, kind, amount, label, fund_request_id, created_by, created_by_name, created_by_designation, created_at)
SELECT r.academic_year_id, a.id, 'release', -r.amount_requested,
       'Cash released for ' || r.request_no || ' to ' || r.requestor_name || ' (before releases were recorded)', r.id,
       r.approved_by, COALESCE(r.approved_by_name, 'System'), r.approved_by_designation, COALESCE(r.approved_at, r.submitted_at)
FROM fund_requests r
JOIN money_accounts a ON a.academic_year_id = r.academic_year_id AND a.is_default
WHERE r.kind = 'cash_advance'
  AND r.released_at IS NULL
  AND EXISTS (SELECT 1 FROM liquidation_receipts l WHERE l.fund_request_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM account_movements m WHERE m.fund_request_id = r.id AND m.kind = 'release');
