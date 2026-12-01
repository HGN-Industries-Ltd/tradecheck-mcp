PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS snapshot_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uk_tariff_commodities (
  code TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  third_country_duty_pct REAL NOT NULL,
  specific_duty_json TEXT,
  vat_rate_pct REAL NOT NULL,
  preferential_rates_json TEXT NOT NULL,
  supplementary_unit TEXT,
  effective_from TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS us_hts_commodities (
  hts_code TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  general_rate_pct REAL NOT NULL,
  specific_duty_json TEXT,
  special_rates_json TEXT NOT NULL,
  col2_rate_pct REAL,
  unit_of_qty TEXT,
  section_301_list TEXT,
  section_232_rate_pct REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS us_trade_remedies (
  remedy_id TEXT PRIMARY KEY,
  list_code TEXT NOT NULL,
  origin_iso2 TEXT NOT NULL,
  additional_rate_pct REAL NOT NULL,
  hts_prefix TEXT NOT NULL,
  legal_authority TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sanctions_entries (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('UK_FCDO', 'US_OFAC')),
  unique_ref TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('INDIVIDUAL', 'ENTITY', 'VESSEL')),
  primary_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  regime TEXT NOT NULL,
  listed_on TEXT,
  country TEXT
);

CREATE TABLE IF NOT EXISTS sanctions_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL REFERENCES sanctions_entries(id) ON DELETE CASCADE,
  alias_name TEXT NOT NULL,
  normalized_alias TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uk_companies (
  company_number TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  company_status TEXT NOT NULL,
  company_category TEXT NOT NULL,
  incorporation_date TEXT,
  sic_codes_json TEXT NOT NULL,
  insolvency_flag INTEGER NOT NULL CHECK (insolvency_flag IN (0, 1))
);

CREATE TABLE IF NOT EXISTS validation_rule_packs (
  pack_key TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  source_url TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gpdo_statutory_rules (
  rule_id TEXT PRIMARY KEY,
  si_citation TEXT NOT NULL,
  class_code TEXT NOT NULL,
  rule_json TEXT NOT NULL,
  effective_from TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sanctions_entries_norm_name ON sanctions_entries(normalized_name);
CREATE INDEX IF NOT EXISTS idx_sanctions_aliases_entry_id ON sanctions_aliases(entry_id);
CREATE INDEX IF NOT EXISTS idx_sanctions_aliases_norm_alias ON sanctions_aliases(normalized_alias);
CREATE INDEX IF NOT EXISTS idx_uk_companies_norm_name ON uk_companies(normalized_name);
CREATE INDEX IF NOT EXISTS idx_us_trade_remedies_origin_prefix ON us_trade_remedies(origin_iso2, hts_prefix);
