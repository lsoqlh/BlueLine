// 规范化库的增量建表和种子数据。基础表由 schema.mjs 负责。
// 每步都可重复执行，保持旧库升级与空库初始化的顺序一致。
import { installEvidence } from './evidence.mjs'
import { installTimelineRevisions } from './timeline.mjs'
import { ENTITY_RELATIONS } from '../../modules/process/entity-relations.mjs'

export function ensureSchemaExtras(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(t => t.name)
  upgradeBaseTables(db, tables)
  installMarketCaches(db, tables)
  installForecastLedger(db)
  installEntityRelations(db)
  installContentTables(db)
  installTimelineRevisions(db, tables)
  installEvidence(db)
  installAuditTables(db)
  installResearchTables(db)
  installPortfolio(db)
  installPipelineAssets(db)
}

// Table and column names are static declarations below. Read each table definition
// once and append in the historical order to keep upgrades and clean installs equal.
function addMissingColumns(db, table, columns) {
  const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
  for (const [name, definition] of Object.entries(columns)) {
    if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
  }
}

function upgradeBaseTables(db, tables) {
  if (tables.includes('events')) {
    addMissingColumns(db, 'events', {
      // Rows predating the raw feed had already been enriched. Only mark them on first upgrade.
      enriched: 'INTEGER NOT NULL DEFAULT 0; UPDATE events SET enriched=1;',
      keywords: 'TEXT',
      origin: 'TEXT DEFAULT NULL', // Only explicit 'recovery' rows get the orphan exemption.
      source_quote: 'TEXT',
      quantities: 'TEXT',
      macro_hidden: 'INTEGER NOT NULL DEFAULT 0',
      correction: 'TEXT', // Independent of the original title and amounts, never overwritten by persistState.
    })
  }
  if (tables.includes('event_entities')) addMissingColumns(db, 'event_entities', { origin: 'TEXT' })
  if (tables.includes('event_sources')) addMissingColumns(db, 'event_sources', { url: 'TEXT' })
  if (tables.includes('entities')) {
    addMissingColumns(db, 'entities', {
      empty_streak: 'INTEGER NOT NULL DEFAULT 0',
      analysis: 'TEXT',
      analysis_at: 'TEXT',
      canonical_ref: 'TEXT', // Link aliases without merging rows referenced by foreign keys.
    })
  }
}

function installMarketCaches(db, tables) {
  if (tables.includes('entities')) {
    // Frequent quote updates stay out of the story payload and its write signature.
    db.exec(`CREATE TABLE IF NOT EXISTS stock_market (
      ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
      kind       TEXT NOT NULL,
      payload    TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (ticker, kind)
    )`)
    // 财务数据和要素快照都以 ticker 为主键，随实体删除。
    const createSnapshot = (table) => db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
      payload    TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (ticker)
    )`)
    createSnapshot('company_fundamentals')
    createSnapshot('company_factors')
  }
  // 商品代码可能没有对应实体，因此不使用 stock_market 的 ticker 外键。
  db.exec(`CREATE TABLE IF NOT EXISTS commodity_market (
    symbol     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (symbol, kind)
  )`)
  // 资金流按交易日独立累积，不参与 story 签名。
  db.exec(`CREATE TABLE IF NOT EXISTS market_flows (
    day        TEXT PRIMARY KEY,
    payload    TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  )`)
}

function installForecastLedger(db) {
  // JSON 缓存只展示最近的预测，完整历史以账本为准。
  // forecast_kind：'event'（专题事件预测）/ 'price'（个股涨跌预测）；pred_type：'calendar'（日历事实，
  // 零 alpha 不进 alpha 账本）/ 'result'（结果预测，才是 alpha）。verdict 为空=待验证。
  db.exec(`CREATE TABLE IF NOT EXISTS forecast_events (
    id           TEXT PRIMARY KEY,
    story_id     TEXT NOT NULL,
    kind         TEXT NOT NULL DEFAULT 'event',        -- event | price
    pred_type    TEXT NOT NULL DEFAULT 'result',       -- calendar | result
    date_sensitivity TEXT NOT NULL DEFAULT 'date_sensitive', -- date_sensitive | date_insensitive（生成时分类，与 pred_type 正交）
    date_precision TEXT NOT NULL DEFAULT 'day',        -- day | week | month（date 为精度窗口起点：day=当天/week=该周 7 天内/month=该日历月内）
    date         TEXT NOT NULL,                        -- 预测的预计日期（YYYY-MM-DD，精度窗口起点）
    title        TEXT NOT NULL,
    rationale    TEXT,
    resolution_source TEXT,
    falsification TEXT,
    confidence   TEXT,                                 -- high | medium | low
    probability  REAL,                                 -- 价格预测的方向概率
    baseline_price REAL,                               -- 价格预测基期价
    verdict      TEXT,                                 -- hit | partial | miss | unverifiable（空=待验证；三态裁决 2026-08-26）
    verdict_at   TEXT,
    verdict_note TEXT,
    graded_by    TEXT,                                 -- llm | code | human（裁决方式，抽审追踪；code=Tier0 程序化权威源裁决）
    content_value INTEGER NOT NULL DEFAULT 2,          -- 内容价值 0-3（生成时锁定；存量行默认 2 不追诉）
    value_total  INTEGER NOT NULL DEFAULT 0,           -- 总价值 = 时间 + 内容（生成时锁定；存量行 0 不追诉）
    superseded_at TEXT,                                -- NULL=活跃；非 NULL=已被更新的预测取代（软删，留住"AI 改口"信号）
    superseded_by TEXT,                                -- 取代它的新预测 id（可选，回溯改口链；批量替换难 1:1 关联时留 NULL）
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_forecast_events_story ON forecast_events(story_id)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_forecast_events_verdict ON forecast_events(verdict)`)
  // Legacy forecasts are date-sensitive and exact to the day. Review, benchmark
  // and generation metadata remain NULL wherever the original record lacks them.
  addMissingColumns(db, 'forecast_events', {
    date_sensitivity: "TEXT NOT NULL DEFAULT 'date_sensitive'",
    resolution_source: 'TEXT',
    falsification: 'TEXT',
    superseded_at: 'TEXT',
    superseded_by: 'TEXT',
    date_precision: "TEXT NOT NULL DEFAULT 'day'",
    content_value: 'INTEGER NOT NULL DEFAULT 2',
    value_total: 'INTEGER NOT NULL DEFAULT 0',
    evidence_event_ids: 'TEXT',
    tickers: 'TEXT',
    direction: 'TEXT',
    expected_pct_lo: 'REAL',
    expected_pct_hi: 'REAL',
    price10: 'REAL',
    price50: 'REAL',
    price90: 'REAL',
    horizon_days: 'INTEGER',
    baseline_date: 'TEXT',
    actual_pct: 'REAL',
    review_status: 'TEXT',
    review_note: 'TEXT',
    benchmark_yesterday_hit: 'INTEGER',
    benchmark_ma5_hit: 'INTEGER',
    generation_version: 'TEXT',
    actual_date: 'TEXT', // Price settlement date, distinct from the date of prediction.
  })
}

function installEntityRelations(db) {
  // 种子关系只用于上游分析，不会把上游事件挂到专题中。
  db.exec(`CREATE TABLE IF NOT EXISTS entity_relations (
    from_ref      TEXT NOT NULL,
    to_ref        TEXT NOT NULL,
    kind          TEXT NOT NULL,
    commodity_ref TEXT,
    note          TEXT,
    evidence_url  TEXT,
    source        TEXT NOT NULL DEFAULT 'seed',
    confidence    TEXT NOT NULL DEFAULT 'high',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (from_ref, to_ref, kind)
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_relations_to ON entity_relations(to_ref)`)
  // 幂等播种：种子边是唯一事实来源（暂无 UI 编辑），每次启动 re-assert note/evidence_url/confidence；
  // created_at 只在首次插入时落定（DO UPDATE 不回写 created_at）。
  const seedRel = db.prepare(`INSERT INTO entity_relations
    (from_ref, to_ref, kind, commodity_ref, note, evidence_url, source, confidence, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'seed', ?, ?, ?)
    ON CONFLICT(from_ref, to_ref, kind) DO UPDATE SET
      commodity_ref=excluded.commodity_ref,
      note=excluded.note,
      evidence_url=excluded.evidence_url,
      confidence=excluded.confidence,
      updated_at=excluded.updated_at`)
  const relNow = new Date().toISOString()
  for (const r of ENTITY_RELATIONS) {
    seedRel.run(r.from_ref, r.to_ref, r.kind, r.commodity_ref ?? null, r.note ?? null, r.evidence_url ?? null, r.confidence ?? 'high', relNow, relNow)
  }
}

function installContentTables(db) {
  // v9：地理编码缓存（place_cache）。地名→坐标反查结果，遵守 Nominatim policy（只缓存自用查询，
  // 不做批量/转卖）。query_key = normalizePlaceKey(placeEn|country)，是英文规范名键，不是中文原文。
  // source: osm(网络查) / geo-entities(手写种子) / manual(人工)。幂等 + 重启不丢（命中率的关键）。
  db.exec(`CREATE TABLE IF NOT EXISTS place_cache (
    query_key   TEXT PRIMARY KEY,
    place_zh    TEXT,
    place_en    TEXT,
    country     TEXT,
    lat         REAL NOT NULL,
    lon         REAL NOT NULL,
    osm_type    TEXT,
    addresstype TEXT,
    importance  REAL,
    source      TEXT NOT NULL DEFAULT 'osm',
    resolved_at TEXT NOT NULL,
    hit_count   INTEGER NOT NULL DEFAULT 0
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_place_cache_hit ON place_cache(hit_count)`)

  db.exec(`CREATE TABLE IF NOT EXISTS watchlists (
    account    TEXT NOT NULL,
    id         TEXT NOT NULL,
    name       TEXT NOT NULL,
    tickers    TEXT NOT NULL DEFAULT '[]',
    position   INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account, id)
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS morning_briefs (
    day        TEXT PRIMARY KEY,
    payload    TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)

  db.exec(`CREATE TABLE IF NOT EXISTS management_statements (
    id           TEXT PRIMARY KEY,
    ticker       TEXT NOT NULL,
    date         TEXT,
    source_type  TEXT NOT NULL DEFAULT 'event',
    source_title TEXT,
    quote        TEXT,
    summary      TEXT,
    actions      TEXT NOT NULL DEFAULT '[]',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_management_statements_ticker_date ON management_statements(ticker, date DESC)`)

  addMissingColumns(db, 'management_statements', { url: 'TEXT' })
}

function installAuditTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS forecast_decisions (
    seq INTEGER PRIMARY KEY, forecast_id TEXT NOT NULL, phase TEXT NOT NULL,
    cutoff TEXT NOT NULL, rule_version TEXT NOT NULL, inputs TEXT NOT NULL, outcome TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_decisions_forecast ON forecast_decisions(forecast_id, seq)`)

  // 每个事件只记录一次抽取结果，实际关联以 entity_relations 为准。
  db.exec(`CREATE TABLE IF NOT EXISTS relation_extract_log (
    event_id   TEXT PRIMARY KEY,
    edges      TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
}

function installResearchTables(db) {
  // project_assets：项目结构档案主表（一份项目一行，低频慢变史实数据，规范化）。
  // 字段级参数引用真源在 project_asset_params（规范）；本表数字列为「最新值聚合缓存」，
  //   由同一写入 helper 原子回写（单真源 = params）。
  db.exec(`CREATE TABLE IF NOT EXISTS project_assets (
    project_id        TEXT PRIMARY KEY,
    company_ref       TEXT NOT NULL,
    asset_name        TEXT NOT NULL,
    commodity_ref     TEXT NOT NULL,
    location          TEXT,
    lat               REAL,
    lon               REAL,
    ownership_pct     REAL,
    ownership_note    TEXT,
    stage             TEXT NOT NULL DEFAULT 'exploration',
    resource_oz_aeq   REAL,
    resource_grade_gpt REAL,
    resource_date     TEXT,
    resource_confidence TEXT,
    resource_note     TEXT,
    reserve_ore_mt    REAL,
    silver_grade_gpt  REAL,
    contained_silver_moz REAL,
    reserve_date      TEXT,
    reserve_change    TEXT,
    byproducts        TEXT NOT NULL DEFAULT '[]',
    dfs_publish_date  TEXT,
    dfs_capex_initial REAL,
    capex_currency    TEXT,
    dfs_npv           REAL,
    dfs_npv_rate      REAL,
    dfs_npv_tax_note  TEXT,
    dfs_irr           REAL,
    dfs_lom_years     INTEGER,
    dfs_lom_phases    TEXT,
    dfs_aisc          REAL,
    dfs_aisc_window   TEXT,
    dfs_payable_silver_moz REAL,
    dfs_operating_profit REAL,
    dfs_silver_price_assumption REAL,
    dfs_silver_price_unit TEXT,
    dfs_recovery_pct  REAL,
    metallurgy_note   TEXT,
    assessment_unit   TEXT,
    sensitivity_bands TEXT NOT NULL DEFAULT '[]',
    license_stage     TEXT,
    financing_paths   TEXT,
    deal_type         TEXT,
    deal_note         TEXT,
    evidence_url      TEXT,
    evidence_title    TEXT,
    evidence_date     TEXT,
    extraction_source TEXT,
    field_confidence  TEXT,
    source            TEXT NOT NULL DEFAULT 'manual',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  )`)
  // project_asset_params：字段级引用台账真源（规范）。UNIQUE 键 = 参数指纹
  // （project_id+field+URL+抽取日）：同日同文档重跑不重复行（ON CONFLICT DO UPDATE），
  // 隔日重抽留版本行。
  db.exec(`CREATE TABLE IF NOT EXISTS project_asset_params (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL REFERENCES project_assets(project_id) ON DELETE CASCADE,
    field              TEXT NOT NULL,
    value              REAL,
    value_text         TEXT,
    unit               TEXT,
    currency           TEXT,
    context_snippet    TEXT,
    extraction_source  TEXT NOT NULL,
    field_confidence   TEXT NOT NULL,
    evidence_url       TEXT NOT NULL,
    evidence_title     TEXT,
    evidence_date      TEXT,
    extraction_date    TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    UNIQUE(project_id, field, evidence_url, extraction_date)
  )`)
  // The authority calculation lives in project-db.mjs. Retain superseded versions for audit.
  addMissingColumns(db, 'project_asset_params', {
    params_version: 'TEXT',
    superseded: 'INTEGER NOT NULL DEFAULT 0',
  })
  // license_events：许可演化史（独立小表，规范）；license_stage 快照在 project_assets。
  db.exec(`CREATE TABLE IF NOT EXISTS license_events (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL REFERENCES project_assets(project_id) ON DELETE CASCADE,
    date              TEXT NOT NULL,
    action            TEXT NOT NULL,
    authority         TEXT,
    case_reference    TEXT,
    outcome           TEXT,
    note              TEXT,
    evidence_url      TEXT,
    evidence_title    TEXT,
    evidence_date     TEXT,
    extraction_source TEXT,
    field_confidence  TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  )`)
  // peer_rows：可比公司标头行（规范，零数值复制）。参数经 project_ref JOIN project_assets。
  db.exec(`CREATE TABLE IF NOT EXISTS peer_rows (
    id            TEXT PRIMARY KEY,
    company_ref   TEXT NOT NULL,
    project_ref   TEXT,
    asset_name    TEXT,
    stage         TEXT,
    relation      TEXT NOT NULL,
    relation_note TEXT,
    evidence_url  TEXT,
    source        TEXT NOT NULL DEFAULT 'seed',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    UNIQUE(company_ref, relation)
  )`)
  // supply_demand_facts：行业供需年度事实行（规范，年度低频档规范化）。
  db.exec(`CREATE TABLE IF NOT EXISTS supply_demand_facts (
    id              TEXT PRIMARY KEY,
    commodity_ref   TEXT NOT NULL,
    metric          TEXT NOT NULL,
    year            INTEGER,
    value           REAL,
    unit            TEXT,
    is_qualitative  INTEGER NOT NULL DEFAULT 0,
    note            TEXT,
    source_url      TEXT NOT NULL,
    source_title    TEXT,
    as_of           TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    UNIQUE(commodity_ref, metric, year, source_url)
  )`)
  // external_views：外部引注（规范；机构观点/类比/行业规律，与站内判断分道）。
  db.exec(`CREATE TABLE IF NOT EXISTS external_views (
    id            TEXT PRIMARY KEY,
    category      TEXT NOT NULL,
    quote         TEXT NOT NULL,
    source_url    TEXT NOT NULL,
    source_title  TEXT,
    as_of         TEXT,
    stance        TEXT NOT NULL DEFAULT 'factual',
    note          TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  )`)
  // project_scenarios：情景推演 schema 预留（规范 / 原文照抄落表，本阶段0行）。
  db.exec(`CREATE TABLE IF NOT EXISTS project_scenarios (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES project_assets(project_id) ON DELETE CASCADE,
    path           TEXT NOT NULL,
    price_label    TEXT,
    price_value    REAL,
    price_unit     TEXT,
    price_origin   TEXT,
    probability    TEXT NOT NULL,
    condition_note TEXT,
    evidence_refs  TEXT NOT NULL DEFAULT '[]',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_project_assets_company ON project_assets(company_ref)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_project_params_project ON project_asset_params(project_id, field)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_license_events_project ON license_events(project_id, date DESC)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_peer_rows_company ON peer_rows(company_ref)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sdf_commodity ON supply_demand_facts(commodity_ref, metric)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_external_views_category ON external_views(category)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_project_scenarios_project ON project_scenarios(project_id)`)
}

function installPortfolio(db) {
  // 各市场独立记账，主盘、观察盘和基准共享起算日与本币初始资金。
  db.exec(`CREATE TABLE IF NOT EXISTS pf_accounts (
    account_id   TEXT PRIMARY KEY,               -- 'HK-A'|'HK-B'|'HK-BENCH'|'CN-A'|'CN-B'|'CN-BENCH'
                                                 -- |'AX-A'|'AX-B'|'AX-BENCH'（市场前缀 + 角色，全表唯一）
    name         TEXT NOT NULL,                  -- 主盘(港股)|观察盘(港股)|恒指基准|主盘(A股)|…|沪深300基准|…|S&P/ASX 200基准
    kind         TEXT NOT NULL DEFAULT 'trade',  -- trade | benchmark
    initial_cash REAL NOT NULL DEFAULT 100000,
    currency     TEXT NOT NULL DEFAULT 'HKD',    -- HKD | CNY | AUD（本币；同市场三账户一致，跨市场不做 FX）
    start_date   TEXT NOT NULL,                  -- '2026-09-04'
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS pf_trades (
    trade_id      TEXT PRIMARY KEY,    -- sha1(account_id|signal_id) 确定性 id
    account_id    TEXT NOT NULL REFERENCES pf_accounts(account_id),
    signal_id     TEXT NOT NULL,       -- forecast_events.id（up 信号；定位原始预测=F4）
    ticker        TEXT NOT NULL,       -- Yahoo 式 .HK
    name          TEXT,                -- entities.name_zh/name（入场时快照）
    signal_at     TEXT NOT NULL,       -- forecast_events.created_at（UTC ISO，F1 起点）
    direction     TEXT NOT NULL,       -- 恒 'up'（只做多；无 short 记录）
    probability   REAL,                -- 信号概率（台账记录；展示不裸显，PRD ）
    horizon_days  INTEGER,             -- 信号自身 horizonDays（≠5 时与交易窗口对照，E3）
    baseline_date TEXT,                -- 基期 bar 日期（E2 基线锚 + 出场计数锚；NULL=基线缺失→skip）
    baseline_close REAL,               -- 基期收盘（生成侧复权口径；NULL 同左）
    entry_mode    TEXT,                -- 't1-open'（A）| 'floor-open'（B：前收<区间下沿→判定日次一 bar 开盘）| NULL=未入场
    trigger_day   INTEGER,             -- B 档：1|2|3（判定日序，B6）；A 档与未触发为 NULL
    entry_field   TEXT,                -- 'open'可回查
    entry_bar_date TEXT,               -- 入场 bar（必须 > signal_at 的 HKT 日期，F1/F2）
    entry_time    TEXT,                -- 记账执行时间戳（ISO，F1 用；不参与数值计算）
    entry_price   REAL,                -- 仅 status∈(open,closed) 非空（见 CHECK）
    budget        REAL,                -- P1/P2 计划投入（skipped 行也记录当时可用现金）
    shares        INTEGER,             -- floor(实际投入/entry_price)，整数股
    invested      REAL,                -- shares × entry_price（P2 实际投入）
    exit_rule     TEXT,                -- 't5-close'（E3/B4）| 'early-down'（E4/B5）| NULL
    exit_field    TEXT,                -- 'close' | 'open'
    exit_bar_date TEXT,
    exit_time     TEXT,
    exit_price    REAL,
    pnl           REAL,                -- (exit_price − entry_price) × shares
    pnl_pct       REAL,                -- pnl / invested
    gap           REAL,                -- (entry_price − baseline_close)/baseline_close（E2/B3）
    status        TEXT NOT NULL DEFAULT 'waiting', -- waiting|open|closed|expired|skipped
    skip_reason   TEXT,                -- 'insufficient-cash'|'partial-sleeve-cash'（2026-09-11 A-3c 最小有效仓位闸）
                                       -- |'position-exists'|'max-positions'
                                       -- |'data-gap'|'floor-not-triggered'|'freshness-expired'|'superseded-signal'
    exit_signal_id TEXT,               -- E4：提前平仓触发信号 id（规范 / 建议加列）
    remark        TEXT,                -- '忽略手续费/印花税/分红' + 数据顺延说明
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    -- 状态-字段一致性机检（防前视配套：closed/open 必含完整入场；closed 必含出场；
    -- 未入场状态（waiting/expired/skipped）不得有入场价/股数）
    CHECK ( (status IN ('open','closed') AND entry_price IS NOT NULL AND entry_bar_date IS NOT NULL AND shares IS NOT NULL)
         OR (status NOT IN ('open','closed') AND entry_price IS NULL AND shares IS NULL) ),
    CHECK ( status <> 'closed' OR (exit_price IS NOT NULL AND exit_bar_date IS NOT NULL AND exit_rule IS NOT NULL) )
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pf_trades_acct ON pf_trades(account_id, status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pf_trades_signal ON pf_trades(signal_id)`)
  db.exec(`CREATE TABLE IF NOT EXISTS pf_equity_snapshots (
    account_id     TEXT NOT NULL REFERENCES pf_accounts(account_id),
    bar_date       TEXT NOT NULL,
    equity         REAL NOT NULL,      -- A/B: cash + Σ(持仓股数 × mark)；BENCH: 折算权益
    cash           REAL,               -- A/B；BENCH NULL
    positions_value REAL,              -- A/B；BENCH NULL
    public         INTEGER NOT NULL DEFAULT 0,  -- 1=该自然周最后交易日（周锚点，公开）
    note           TEXT,               -- 顺延/异常说明
    created_at     TEXT NOT NULL,
    PRIMARY KEY (account_id, bar_date)
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pf_snap_public ON pf_equity_snapshots(public, bar_date)`)
  db.exec(`CREATE TABLE IF NOT EXISTS pf_benchmark_bars (
    index_id   TEXT NOT NULL,          -- 'HSI' | 'CSI300' | 'AXJO'（市场标识 + 指数）
    bar_date   TEXT NOT NULL,          -- 该指数日线 bar 日期（= 该市场日历轴）
    open       REAL,                   -- 起算日开盘（折算锚点，PRD ）
    close      REAL,                   -- 当日收盘（折算权益）
    source     TEXT NOT NULL,          -- 'yahoo-chart-v8' | 'eodhd-index'
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (index_id, bar_date)   -- 多指数序列独立（v26 首版为 bar_date 单列 PK，本次修订扩复合）
  )`)
  const nowIso = new Date().toISOString()
  const seed = db.prepare(`INSERT OR IGNORE INTO pf_accounts (account_id, name, kind, initial_cash, currency, start_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  function seedMarket(market, label, benchmark, currency) {
    const initial = [100000, currency, '2026-09-04', nowIso, nowIso]
    seed.run(`${market}-A`, `主盘(${label})`, 'trade', ...initial)
    seed.run(`${market}-B`, `观察盘(${label})`, 'trade', ...initial)
    seed.run(`${market}-BENCH`, benchmark, 'benchmark', ...initial)
  }
  seedMarket('HK', '港股', '恒指基准', 'HKD')
  seedMarket('CN', 'A股', '沪深300基准', 'CNY')
  seedMarket('AX', '澳股', 'S&P/ASX 200基准', 'AUD')
}

function installPipelineAssets(db) {
  // 仅记录原文披露的候选药、阶段、状态和靶点，未披露字段保留 NULL。
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_assets (
    id             TEXT PRIMARY KEY,
    ref            TEXT NOT NULL,
    drug_code      TEXT,
    drug_name      TEXT,
    target         TEXT,
    moa            TEXT,
    indication     TEXT,
    phase          TEXT,
    status         TEXT,
    region         TEXT,
    milestone_date TEXT,
    milestone_type TEXT,
    source_type    TEXT,
    source_url     TEXT,
    detail         TEXT NOT NULL DEFAULT '{}',
    verified       TEXT NOT NULL DEFAULT 'partial',
    fetched_at     INTEGER NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_assets_ref ON pipeline_assets(ref, phase)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_assets_milestone ON pipeline_assets(milestone_date DESC)`)
}
