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
  effective_from TEXT NOT NULL,
  validity_end_date TEXT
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

CREATE TABLE IF NOT EXISTS cbam_cn_rules (
  cn_code TEXT PRIMARY KEY,
  sector TEXT NOT NULL CHECK (sector IN ('CEMENT', 'IRON_AND_STEEL', 'ALUMINIUM', 'FERTILISERS', 'HYDROGEN', 'ELECTRICITY')),
  description TEXT NOT NULL,
  uk_cbam_in_scope INTEGER NOT NULL CHECK (uk_cbam_in_scope IN (0, 1)),
  eu_cbam_in_scope INTEGER NOT NULL CHECK (eu_cbam_in_scope IN (0, 1)),
  uk_default_tco2e_per_tonne REAL,
  uk_markup_pct REAL NOT NULL,
  eu_emissions_scope TEXT NOT NULL CHECK (eu_emissions_scope IN ('DIRECT_ONLY', 'DIRECT_AND_INDIRECT')),
  statutory_source TEXT NOT NULL,
  effective_from TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS aml_country_risk (
  iso2 TEXT PRIMARY KEY,
  country_name TEXT NOT NULL,
  fatf_status TEXT NOT NULL CHECK (fatf_status IN ('BLACK_LIST', 'GREY_LIST', 'NONE')),
  uk_mlr_high_risk INTEGER NOT NULL CHECK (uk_mlr_high_risk IN (0, 1)),
  eu_tax_status TEXT NOT NULL CHECK (eu_tax_status IN ('ANNEX_I_BLACKLIST', 'ANNEX_II_GREYLIST', 'NONE')),
  uk_arms_embargo INTEGER NOT NULL CHECK (uk_arms_embargo IN (0, 1)),
  ofac_comprehensive_embargo INTEGER NOT NULL CHECK (ofac_comprehensive_embargo IN (0, 1)),
  eu_restrictive_measures INTEGER NOT NULL CHECK (eu_restrictive_measures IN (0, 1)),
  statutory_sources_json TEXT NOT NULL,
  effective_from TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_control_entries (
  control_code TEXT PRIMARY KEY,
  category INTEGER NOT NULL CHECK (category >= 0 AND category <= 9 OR category = 99),
  group_code TEXT NOT NULL,
  regime_list TEXT NOT NULL CHECK (regime_list IN ('DUAL_USE_ANNEX_I', 'UK_MILITARY_LIST')),
  title TEXT NOT NULL,
  technical_summary TEXT NOT NULL,
  statutory_citation TEXT NOT NULL,
  effective_from TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_control_cn_correlations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cn_prefix TEXT NOT NULL,
  control_code TEXT NOT NULL REFERENCES export_control_entries(control_code) ON DELETE CASCADE,
  match_note TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sanctions_entries_norm_name ON sanctions_entries(normalized_name);
CREATE INDEX IF NOT EXISTS idx_sanctions_aliases_entry_id ON sanctions_aliases(entry_id);
CREATE INDEX IF NOT EXISTS idx_sanctions_aliases_norm_alias ON sanctions_aliases(normalized_alias);
CREATE INDEX IF NOT EXISTS idx_uk_companies_norm_name ON uk_companies(normalized_name);
CREATE INDEX IF NOT EXISTS idx_us_trade_remedies_origin_prefix ON us_trade_remedies(origin_iso2, hts_prefix);
CREATE INDEX IF NOT EXISTS idx_cbam_cn_sector ON cbam_cn_rules(sector);
CREATE INDEX IF NOT EXISTS idx_export_control_category ON export_control_entries(category);
CREATE INDEX IF NOT EXISTS idx_export_control_cn_prefix ON export_control_cn_correlations(cn_prefix);
