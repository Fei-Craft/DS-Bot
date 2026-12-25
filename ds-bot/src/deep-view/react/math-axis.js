// The smallest gap between two labels, in pixels: room for about seven digits.
const LABEL_GAP = 56;
// Both axes share one scale, so they share one step. It comes from the scale on screen, not
// from the bounds asked for: the plot widens an axis to keep its proportions, and zooming moves it.
function axisStep(pixelsPerUnit) {
  const rough = LABEL_GAP / pixelsPerUnit;
  if (!Number.isFinite(rough) || rough <= 0) return 1;
  const base = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5].map((k) => k * base).find((step) => step >= rough) ?? 10 * base;
}
// As many decimals as the step needs, so neighbouring labels always differ.
function axisLabel(value, step) {
  const decimals = Math.min(100, Math.max(0, -Math.floor(Math.log10(step))));
  return String(Number(value.toFixed(decimals)));
}
export {
  LABEL_GAP,
  axisLabel,
  axisStep
};
