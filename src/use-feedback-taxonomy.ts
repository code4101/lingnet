import { useEffect, useState } from 'react'
import { api } from './client.ts'
import type { FeedbackTaxonomy } from './domain.ts'

export function useFeedbackTaxonomy() {
  const [taxonomy, setTaxonomy] = useState<FeedbackTaxonomy>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void api.feedbackTaxonomy(controller.signal).then(value => {
      if (!controller.signal.aborted) setTaxonomy(value)
    }).catch(() => { if (!controller.signal.aborted) setTaxonomy(undefined) })
    return () => controller.abort()
  }, [revision])
  return { taxonomy, refreshTaxonomy: () => setRevision(value => value + 1) }
}
