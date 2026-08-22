CREATE TABLE effect_ledger (
  effect_key text PRIMARY KEY
    CHECK (effect_key ~ '^effect:v1:[a-f0-9]{64}$'),
  effect_identity_version text NOT NULL
    CHECK (effect_identity_version = '1'),
  effect_type text NOT NULL
    CHECK (effect_type IN (
      'crm.lead.upsert',
      'crm.opportunity.upsert',
      'crm.follow_up.upsert',
      'sales.hot_alert.create_once'
    )),
  operation text NOT NULL
    CHECK (operation IN ('upsert', 'create_once')),
  external_lead_id text NOT NULL
    CHECK (external_lead_id ~ '\S'),
  desired_state_hash text NOT NULL
    CHECK (desired_state_hash ~ '^state:v1:[a-f0-9]{64}$'),
  applied_state_hash text
    CHECK (applied_state_hash IS NULL OR applied_state_hash ~ '^state:v1:[a-f0-9]{64}$'),
  pending_desired_state_hash text
    CHECK (
      pending_desired_state_hash IS NULL OR
      pending_desired_state_hash ~ '^state:v1:[a-f0-9]{64}$'
    ),
  execution_state_hash text
    CHECK (execution_state_hash IS NULL OR execution_state_hash ~ '^state:v1:[a-f0-9]{64}$'),
  status text NOT NULL
    CHECK (status IN (
      'planned',
      'executing',
      'succeeded',
      'failed_retryable',
      'failed_terminal',
      'blocked'
    )),
  attempt_count integer NOT NULL DEFAULT 0
    CHECK (attempt_count >= 0),
  execution_token uuid,
  lease_expires_at timestamptz,
  external_reference varchar(200)
    CHECK (
      external_reference IS NULL OR
      external_reference ~ '^[A-Za-z0-9._:/-]{1,200}$'
    ),
  last_error_code varchar(64)
    CHECK (
      last_error_code IS NULL OR
      last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'
    ),
  retryable boolean,
  blocked_by text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_attempt_at timestamptz,
  completed_at timestamptz,
  CONSTRAINT effect_type_operation_matches CHECK (
    (effect_type = 'sales.hot_alert.create_once' AND operation = 'create_once') OR
    (effect_type <> 'sales.hot_alert.create_once' AND operation = 'upsert')
  ),
  CONSTRAINT executing_claim_fields_match CHECK (
    (
      status = 'executing' AND
      execution_token IS NOT NULL AND
      execution_state_hash IS NOT NULL AND
      lease_expires_at IS NOT NULL
    ) OR (
      status <> 'executing' AND
      execution_token IS NULL AND
      execution_state_hash IS NULL AND
      lease_expires_at IS NULL AND
      pending_desired_state_hash IS NULL
    )
  ),
  CONSTRAINT failure_metadata_matches CHECK (
    (status = 'failed_retryable' AND retryable IS TRUE AND last_error_code IS NOT NULL) OR
    (status = 'failed_terminal' AND retryable IS FALSE AND last_error_code IS NOT NULL) OR
    (status NOT IN ('failed_retryable', 'failed_terminal') AND retryable IS NULL AND last_error_code IS NULL)
  )
);

CREATE INDEX effect_ledger_status_lease_idx
  ON effect_ledger (status, lease_expires_at)
  WHERE status = 'executing';

CREATE INDEX effect_ledger_external_lead_idx
  ON effect_ledger (external_lead_id);
