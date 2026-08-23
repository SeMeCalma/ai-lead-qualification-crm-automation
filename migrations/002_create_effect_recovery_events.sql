CREATE TABLE effect_recovery_events (
  recovery_key text PRIMARY KEY
    CHECK (recovery_key ~ '^recovery:v1:[a-f0-9]{64}$'),
  effect_key text NOT NULL
    REFERENCES effect_ledger(effect_key) ON UPDATE RESTRICT ON DELETE RESTRICT,
  previous_status text NOT NULL
    CHECK (previous_status = 'failed_terminal'),
  observed_attempt_count integer NOT NULL
    CHECK (observed_attempt_count >= 1),
  observed_desired_state_hash text NOT NULL
    CHECK (observed_desired_state_hash ~ '^state:v1:[a-f0-9]{64}$'),
  observed_error_code varchar(64) NOT NULL
    CHECK (observed_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  observed_failed_at timestamptz NOT NULL,
  reason_code text NOT NULL
    CHECK (reason_code IN ('configuration_fix', 'implementation_fix')),
  recovered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX effect_recovery_events_effect_key_idx
  ON effect_recovery_events (effect_key, recovered_at);
