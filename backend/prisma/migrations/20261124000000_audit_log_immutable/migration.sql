-- The AuditLog is the permanent record of who approved/rejected/uploaded/
-- lifted what. It must be append-only: the database itself refuses to change
-- or remove a row, so no admin account, API route or script can rewrite it.
CREATE OR REPLACE FUNCTION "auditlog_block_changes"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditLog_no_update_delete"
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION "auditlog_block_changes"();

CREATE TRIGGER "AuditLog_no_truncate"
  BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION "auditlog_block_changes"();
