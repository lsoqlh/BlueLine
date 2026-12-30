// 仅服务器建立，JSON 请求无法注入这项核验结果。Symbol 可随对象展开传递。
import { createHash } from 'node:crypto'
export const documentEvidence = Symbol('document-evidence')

export function describeDocument(article, outcome) {
  const url = article?.browserUrl || article?.url || null
  const key = article?.artCode || article?.guid || url
  return {
    documentId: key ? createHash('sha256').update(String(key)).digest('hex') : null,
    source: String(article?.domain || article?.source || 'unknown'),
    url, retrievedAt: article?.retrievedAt ?? article?.fetchedAt ?? null,
    checkedAt: new Date().toISOString(), outcome, extractor: 'quote-2026-12-24.1',
  }
}

export function installEvidence(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS event_documents (
    event_id TEXT NOT NULL, document_id TEXT, source TEXT NOT NULL, article_url TEXT,
    retrieved_at TEXT, checked_at TEXT NOT NULL, outcome TEXT NOT NULL, extractor TEXT NOT NULL,
    UNIQUE(event_id,source,document_id,checked_at)
  )`)
}

export function writeEvidence(db, event) {
  const row = event[documentEvidence]
  if (!row) return
  db.prepare(`INSERT INTO event_documents VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`).run(event.id, row.documentId, row.source, row.url,
      row.retrievedAt, row.checkedAt, row.outcome, row.extractor)
}

export function sourceCoverage(rows) {
  const totals = Object.create(null)
  for (const { source, outcome } of rows) {
    const line = totals[source] ??= { total: 0, verified: 0, missing: 0, unchecked: 0, rejected: 0 }
    line.total++
    line[outcome]++
  }
  return totals
}
