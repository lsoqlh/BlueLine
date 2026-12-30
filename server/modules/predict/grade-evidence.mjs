// Keep the exact mapping from model-facing ordinal numbers to stored evidence.
// The evidence order is determined here, before the model sees the prompt.
export function gradeEvidenceLines(events, maxEvents, ids = []) {
  const summaryOf = (ev) => String(ev?.summary ?? '').trim()
  // Exclude forward-looking calendars. Only retrospective events can establish an outcome.
  return [...(events ?? [])]
    .filter((ev) => !String(ev?.id ?? '').startsWith('srv-cal-'))
    .filter((ev) => !String(ev?.id ?? '').startsWith('srv-macro-'))
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, Math.max(1, Number(maxEvents) || 60))
    .map((ev, i) => {
      ids.push(String(ev.id))
      const summary = summaryOf(ev).slice(0, 120)
      return `- [${i}] ${String(ev.date).slice(0, 10)} ${ev.title}${summary ? `｜${summary}` : ''}${ev.correction ? `｜更正 ${ev.correction}` : ''}`
    })
    .join('\n')
}

// Authority indices are local to a prediction. Event indices refer to the shared prompt.
export function parseForecastVerdicts(list, out, { verifierByRow, eligibleIds, sanitizeVerdictNote }) {
  const verdicts = Array.isArray(out?.verdicts) ? out.verdicts : []
  const m = new Map()
  for (const v of verdicts) {
    const i = Number(v?.i)
    if (!Number.isInteger(i) || i < 0 || i >= list.length) continue
    if (!['hit', 'partial', 'miss', 'unverifiable'].includes(v?.status)) continue
    const id = list[i].id
    const verified = verifierByRow.get(id)?.evidenceLines ?? []
    const events = v.evidenceIndices ?? []
    const authority = v.authorityIndices ?? []
    const valid = (indices, values) => Array.isArray(indices) && indices.every(index => Number.isInteger(index) && !!values[index])
    const supported = valid(events, eligibleIds) && valid(authority, verified) && (events.length || authority.length)
    const reject = !supported && v.status !== 'unverifiable'
    m.set(id, { status: reject ? 'unverifiable' : v.status, note: reject ? '缺少可核实的裁决依据' : sanitizeVerdictNote(v?.note),
      refs: supported ? events.map(index => eligibleIds[index]) : [], authority: supported ? authority : [],
      gradedAt: new Date().toISOString(), by: 'llm' })
  }
  return m
}
