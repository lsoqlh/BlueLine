import { useEffect, useState } from 'react'

type BoardState<T> =
  | { status: 'loading' | 'error'; payload: null }
  | { status: 'ok'; payload: T }

// One cache per endpoint. Concurrent mounts share a request, including in StrictMode.
// An invalid response must stay retryable, while an empty dataset is a valid result.
export function boardSource<T>(request: () => Promise<Response>, normalize: (raw: unknown) => T | null) {
  let cache: { at: number; payload: T } | undefined
  let pending: Promise<T | null> | undefined

  function cached() {
    return cache && Date.now() - cache.at < 60_000 ? cache.payload : null
  }

  function load() {
    pending ??= request()
      .then(async response => response.ok ? normalize(await response.json()) : null)
      .then(payload => {
        if (payload !== null) cache = { at: Date.now(), payload }
        return payload
      })
      .catch(() => null)
      .finally(() => { pending = undefined })
    return pending
  }

  return { cached, load }
}

export function useBoard<T>(source: ReturnType<typeof boardSource<T>>) {
  const [state, setState] = useState<BoardState<T>>(() => {
    const payload = source.cached()
    return payload !== null ? { status: 'ok', payload } : { status: 'loading', payload: null }
  })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const current = source.cached()
    if (current !== null) {
      setState({ status: 'ok', payload: current })
      return
    }
    let alive = true
    setState({ status: 'loading', payload: null })
    void source.load().then(payload => {
      if (alive) setState(payload === null ? { status: 'error', payload: null } : { status: 'ok', payload })
    })
    return () => { alive = false }
  }, [source, attempt])

  return { state, retry: () => setAttempt(n => n + 1) }
}

export function boardNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export const boardString = (v: unknown): string => typeof v === 'string' ? v : ''
