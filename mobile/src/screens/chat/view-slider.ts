// A slider drag arrives as a percent of the track, so it maps back to the card's declared
// range. With a step the value quantizes from min (a 5-25 range with step 10 yields 5/15/25,
// never 0 or 20); without one the range stays continuous, as the desktop slider renders it.
// Neither path rounds the base: a large min keeps every step of its own precision.
export function sliderValue(percent: number, min: number, max: number, step?: number): number {
  const raw = min + (percent / 100) * (max - min)
  if (step === undefined || !(step > 0)) return Math.min(max, Math.max(min, raw))
  const snapped = min + Math.round((raw - min) / step) * step
  // 0.05 x 6 lands on 0.30000000000000004; round to the decimals the range declares instead.
  const places = Math.min(20, Math.max(decimalPlaces(min), decimalPlaces(step)))
  return Math.min(max, Math.max(min, Number(snapped.toFixed(places))))
}

function decimalPlaces(value: number): number {
  const [mantissa = '', exponent = '0'] = String(value).split('e')
  const fraction = mantissa.split('.')[1]?.length ?? 0
  return Math.max(0, fraction - Number(exponent))
}
