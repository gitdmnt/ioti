-- OWNER: CoreProjects (the ioti app's schema, app::SCHEMA). One row per run of a command that a shim of
-- `command_limits` let through after taking a slot (shim.rs appends it to a file, the app moves it here).
CREATE TABLE IF NOT EXISTS command_waits (
  ts INTEGER NOT NULL,                -- when the slot was taken (unix ms)
  command TEXT NOT NULL,              -- the name the shim stands for (cargo, ...); no arguments
  wait_ms INTEGER NOT NULL            -- time spent waiting for a slot; 0 = one was free
);
CREATE INDEX IF NOT EXISTS idx_command_waits_ts ON command_waits(ts);
