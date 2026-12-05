-- Recorded income is still never edited, only voided, with one exception: whether it is
-- confidential may be switched on or off, also after a void. Nothing else may change with it.
CREATE OR REPLACE FUNCTION guard_other_income() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'other income is never deleted'; END IF;
  IF (to_jsonb(NEW) - 'is_confidential') = (to_jsonb(OLD) - 'is_confidential') THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'voided'
     OR NEW.status <> 'voided'
     OR NEW.is_confidential <> OLD.is_confidential
     OR (to_jsonb(NEW) - ARRAY['status', 'voided_at', 'voided_by', 'voided_by_name', 'void_reason'])
        <> (to_jsonb(OLD) - ARRAY['status', 'voided_at', 'voided_by', 'voided_by_name', 'void_reason']) THEN
    RAISE EXCEPTION 'other income is not editable; void it instead';
  END IF;
  RETURN NEW;
END $$;
