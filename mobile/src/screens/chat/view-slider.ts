// A slider drag arrives as a percent of the track, so it has to map back to the card's
// declared range. With a step the value quantizes from min (a 5-25 range with step 10
// yields 5/15/25, never 0 or 20); without one the range stays continuous, as the desktop
// slider renders it, so a fractional range keeps its own values.
export function sliderValue(percent: number, min: number, max: number, step?: number): number {
  const raw = min + (percent / 100) * (max - min)
  const snapped = step !== undefined && step > 0 ? min + Math.round((raw - min) / step) * step : raw
  return Math.min(max, Math.max(min, Number(snapped.toPrecision(12))))
}
