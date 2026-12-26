import type { Driver } from './driver.mjs'

type Rates = NonNullable<Driver['billingRates']>

// CNY per million tokens is also micro-CNY per token. Display-only price hints
// do not supply a spend ceiling and are never consulted by this check.
export function validRates(rates: Rates | undefined): rates is Rates {
  return (
    !!rates &&
    rates.currency === 'CNY' &&
    !!rates.source &&
    Number.isFinite(rates.input) &&
    rates.input >= 0 &&
    Number.isFinite(rates.output) &&
    rates.output > 0
  )
}
