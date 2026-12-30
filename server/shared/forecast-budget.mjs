import { LIMITS } from './limits.mjs'
import { forecastRequest } from './llm.mjs'
import { API_KEY, ARK_API_KEY, budgetSnapshot, recordLLMUsage, tokenCostCny } from './metering.mjs'
import { assertCurrentWriter } from './task-queue.mjs'

const configured = [API_KEY && 'deepseek', ARK_API_KEY && 'doubao'].filter(Boolean)
const denied = reason => Object.assign(new Error(reason), { code: 'BUDGET_CAP' })

// A reservation precedes every dispatch. Unknown usage stays charged for its day.
// The worker may recover the same operation after a crash, never reset its allowance.
export function createForecastCaller(db, operation, {
  providers = configured, snapshot = budgetSnapshot, request = forecastRequest,
  review = LIMITS.forecast.reviewEnabled, price = tokenCostCny, record = recordLLMUsage,
} = {}) {
  if (!providers.length) throw denied('No forecast provider configured')
  db.exec(`CREATE TABLE IF NOT EXISTS forecast_attempts (
    operation TEXT NOT NULL, step TEXT NOT NULL, attempt INTEGER NOT NULL,
    day TEXT NOT NULL, provider TEXT NOT NULL, amount REAL NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(operation,step,attempt)
  );
  CREATE INDEX IF NOT EXISTS forecast_open ON forecast_attempts(day) WHERE state!='settled'`)
  const releasePlan = () => db.prepare("DELETE FROM forecast_attempts WHERE operation=? AND state='planned'").run(operation)
  const reserve = db.prepare('INSERT INTO forecast_attempts VALUES(?,?,?,?,?,?,?)')
  function admit(step, bytes, maxTokens) {
    db.exec('BEGIN IMMEDIATE')
    try {
      assertCurrentWriter(db)
      const prior = db.prepare("SELECT step,state,attempt FROM forecast_attempts WHERE operation=? AND state!='planned'").all(operation)
      const last = prior.find(row => row.step === step)
      if (last && (last.state !== 'pending' || prior.some(row => row.attempt === 2))) throw denied('Forecast retry exhausted')
      const attempt = last ? 2 : 1
      const provider = providers[attempt - 1] ?? providers[0]
      const budget = snapshot()
      if (budget.available === false) throw denied('Usage ledger unavailable')
      releasePlan()
      // UTF-8 bytes bound prompt tokens conservatively. Allow for message framing.
      const amount = price(provider, {}, bytes + 512, maxTokens)
      reserve.run(operation, step, attempt, budget.day, provider, amount, 'pending')
      if (review && step === 'generate') {
        // The review repeats context and includes generated text. Reprice the
        // exact serialized prompt before review, while still under the cap.
        const planned = price(providers[0], {}, bytes + 4096 + 4 * maxTokens, LIMITS.forecast.reviewMaxTokens)
        reserve.run(operation, 'review', 1, budget.day, providers[0], planned, 'planned')
      }
      const open = db.prepare(`SELECT count(*) calls, sum(amount) cost FROM forecast_attempts
        WHERE day=? AND state!='settled'`).get(budget.day)
      if (!(open.calls + budget.llmCallsToday <= budget.autoDailyLlmCallCap
          && Number.isFinite(open.cost) && open.cost > 0
          && open.cost + budget.variableCostCnyToday <= budget.autoDailyVariableCnyCap)) {
        throw denied('Insufficient daily allowance for forecast and review')
      }
      db.exec('COMMIT')
      return { provider, attempt }
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw err
    }
  }

  let nextStep = 'generate'
  async function call(system, user, _onRetry, options = {}) {
    const step = nextStep
    const maxTokens = options.maxTokens ?? LIMITS.llm.predictionMaxTokens
    for (;;) {
      const { provider, attempt } = admit(step, Buffer.byteLength(system) + Buffer.byteLength(user), maxTokens)
      let responded = false
      function onUsage(name, usage) {
        responded = true
        if (!usage) return
        const saved = (options.onUsage ?? record)(name, usage)
        const input = Number(usage.prompt_tokens ?? usage.input_tokens)
        const output = Number(usage.completion_tokens ?? usage.output_tokens)
        if (saved && Number.isFinite(input + output)) {
          db.prepare(`UPDATE forecast_attempts SET state='settled', amount=?
            WHERE operation=? AND step=? AND attempt=?`).run(price(name, usage, input, output), operation, step, attempt)
        }
      }
      try {
        const out = await request(provider, system, user, { ...options, maxTokens, onUsage })
        responded = true
        if (!Array.isArray(step === 'generate' ? out?.events : out?.reviews)) throw new Error('Malformed forecast response')
        nextStep = 'review'
        return out
      } catch (err) {
        if (responded || attempt === 2 || err.name === 'AbortError' || err.code === 'BUDGET_CAP'
          || /^(DeepSeek|Doubao) 4(?!29)/.test(err.message)) throw err
        // A transport failure can still be billable. Re-enter admission once.
      }
    }
  }
  call.releasePlan = releasePlan
  return call
}
