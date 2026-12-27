-- One row per command id. The primary key is the whole duplicate defence: it has no expiry.
CREATE TABLE commands (
  command_key   VARCHAR(64) NOT NULL PRIMARY KEY,
  command_id    VARCHAR(64) NOT NULL,
  battery_id    VARCHAR(64) NOT NULL,
  action        VARCHAR(16) NOT NULL,
  power_kw      NUMERIC(6, 2) NOT NULL,
  fingerprint   VARCHAR(64) NOT NULL,
  state         VARCHAR(16) NOT NULL
    CHECK (state IN ('RESERVED','SENDING','SUCCEEDED','REFUSED','UNKNOWN','NOT_EXECUTED','CONFLICT')),
  valid_until   TIMESTAMP WITH TIME ZONE NOT NULL,
  first_send_at TIMESTAMP WITH TIME ZONE,
  device_ref    VARCHAR(128),
  created_at    TIMESTAMP WITH TIME ZONE NOT NULL,
  updated_at    TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE INDEX commands_state ON commands (state);

-- Readings from a SIMULATED battery. The key makes a re-sent batch harmless.
CREATE TABLE readings (
  battery_id    VARCHAR(64) NOT NULL,
  taken_at      TIMESTAMP WITH TIME ZONE NOT NULL,
  soc_percent   NUMERIC(5, 2) NOT NULL,
  power_kw      NUMERIC(6, 2) NOT NULL,
  temperature_c NUMERIC(5, 2) NOT NULL,
  simulated     BOOLEAN NOT NULL,
  PRIMARY KEY (battery_id, taken_at)
);
