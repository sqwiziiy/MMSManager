-- No table rebuild: preserve server IDs, grants, references and recovery journals.
-- Only this provider may own rows until non-local background workers are implemented.
ALTER TABLE local_servers ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'local'
  CONSTRAINT local_servers_provider_check CHECK (provider_id = 'local');
