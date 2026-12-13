-- The funnel counts all identities and their first sessions in the same scan.
-- No application query filters or orders by last_active_at alone. Keep the
-- checkpoint data and avoid maintaining an index on every activity write.
DROP INDEX IF EXISTS daemons_last_active;
