-- This snapshot is populated privately by the database operator.
CREATE TABLE earnings_setup_baseline (
 id INTEGER PRIMARY KEY CHECK(id=1),
 captured_at INTEGER NOT NULL CHECK(captured_at>0)
);
CREATE TABLE earnings_setup_cohort (
 worker TEXT PRIMARY KEY NOT NULL REFERENCES workers(id)
);
