-- Schema for the local LCA database built by loader/load_lca.py and read by
-- local-server/. Single source of truth: both sides load this file.
--
-- Deliberately NOT stored (personal data): employer point-of-contact names,
-- emails and phones; attorney/agent names, emails and phones; preparer
-- names and emails; employer phone numbers, street addresses and FEIN.

CREATE TABLE IF NOT EXISTS lca_cases (
  case_number          TEXT PRIMARY KEY,
  fiscal_year          INTEGER NOT NULL,
  source_rank          INTEGER NOT NULL,   -- fiscal_year*10 + quarter; newer cumulative files win
  case_status          TEXT,
  received_date        TEXT,               -- ISO 8601 date
  decision_date        TEXT,
  visa_class           TEXT,
  job_title            TEXT,
  soc_code             TEXT,
  soc_title            TEXT,
  full_time            INTEGER,            -- 1 = Y, 0 = N, NULL = not reported
  begin_date           TEXT,
  end_date             TEXT,
  total_workers        INTEGER,
  employer_name        TEXT,
  employer_key         TEXT,               -- normalized name used for grouping
  employer_city        TEXT,
  employer_state       TEXT,
  naics_code           TEXT,
  worksite_city        TEXT,
  worksite_county      TEXT,
  worksite_state       TEXT,
  worksite_postal_code TEXT,
  wage_from            REAL,
  wage_to              REAL,
  wage_unit            TEXT,
  wage_annual          REAL,               -- wage_from annualized; NULL when out of plausible range
  prevailing_wage      REAL,
  pw_unit              TEXT,
  pw_annual            REAL,
  pw_wage_level        TEXT,
  h1b_dependent        TEXT,
  willful_violator     TEXT,
  lawfirm_name         TEXT,               -- business name only, never a person
  source_file          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS load_manifest (
  source_file    TEXT PRIMARY KEY,
  fiscal_year    INTEGER NOT NULL,
  source_rank    INTEGER NOT NULL,
  file_size      INTEGER NOT NULL,
  status         TEXT NOT NULL,            -- in_progress | complete
  rows_read      INTEGER NOT NULL DEFAULT 0,
  rows_upserted  INTEGER NOT NULL DEFAULT 0,
  rows_skipped   INTEGER NOT NULL DEFAULT 0,
  wage_nulled    INTEGER NOT NULL DEFAULT 0,
  skip_reasons   TEXT NOT NULL DEFAULT '{}',
  started_at     TEXT NOT NULL,
  finished_at    TEXT
);

-- Rebuilt after every load from lca_cases.
CREATE TABLE IF NOT EXISTS employer_stats (
  employer_key      TEXT PRIMARY KEY,
  employer_name     TEXT NOT NULL,
  hq_state          TEXT,
  filings           INTEGER NOT NULL,
  certified         INTEGER NOT NULL,
  denied            INTEGER NOT NULL,
  withdrawn         INTEGER NOT NULL,
  first_fy          INTEGER,
  last_fy           INTEGER,
  h1b_dependent     INTEGER NOT NULL,      -- 1 if any filing says Yes
  willful_violator  INTEGER NOT NULL
);
