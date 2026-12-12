import { useEffect, useState } from 'react'
import { api } from '../api'
import type { StrategyCatalogEntry } from '../types'

export function RunnableStrategies({ onBacktest }: { onBacktest: (id: string) => void }) {
  const [catalog, setCatalog] = useState<StrategyCatalogEntry[]>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void api.backtestOptions(controller.signal).then(({ strategies }) => {
      if (!controller.signal.aborted) setCatalog(strategies.filter((strategy) => strategy.runnable))
    }).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [attempt])

  return <section className="panel" aria-label="Backtest strategies">
    <div className="panel-header"><h2>Backtest strategies</h2></div>
    {error ? <p role="alert">Couldn’t load backtest strategies.{' '}
      <button type="button" className="btn-link" onClick={() => {
        setError(false)
        setAttempt((value) => value + 1)
      }}>Retry</button>
    </p> : !catalog ? <p role="status">Loading backtest strategies…</p> :
      catalog.length === 0 ? <p>No strategies are available for backtesting.</p> :
      <div className="strategy-catalog-list">
        {catalog.map((strategy) => (
          <article key={strategy.id} className="strategy-catalog-row">
            <div className="strategy-catalog-main">
              <div className="strategy-catalog-top">
                <h3 className="entity-title">{strategy.name}</h3>
                <span className="status-pill status-pill-saved">Ready to backtest</span>
              </div>
              <p className="panel-sub">{strategy.summary}</p>
              <dl className="strategy-rules-mini">
                <div><dt>Entry</dt><dd>{strategy.entryModel}</dd></div>
                <div><dt>Stop</dt><dd>{strategy.stopModel}</dd></div>
                <div><dt>Target</dt><dd>{strategy.targetModel}</dd></div>
              </dl>
            </div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onBacktest(strategy.id)}>
              Backtest settings
            </button>
          </article>
        ))}
      </div>}
  </section>
}
