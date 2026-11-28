/** Below this share of colourful pixels an icon reads as grey, so it gets no tint. */
const MIN_COLOURFUL_SHARE = 0.04;

/**
 * An icon's dominant colour as `rgb(...)` from RGBA pixels, weighted toward saturated pixels so
 * a white or black backdrop does not wash it out. Null when the icon is grey.
 */
export function dominantImageTint(pixels: Uint8ClampedArray): string | null {
  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    const r = pixels[index]!;
    const g = pixels[index + 1]!;
    const b = pixels[index + 2]!;
    const alpha = pixels[index + 3]! / 255;
    if (alpha < 0.5) continue;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const lightness = (max + min) / 510;
    if (lightness < 0.08 || lightness > 0.94) continue;
    const saturation = (max - min) / 255;
    const pixelWeight = saturation * saturation * alpha;
    red += r * pixelWeight;
    green += g * pixelWeight;
    blue += b * pixelWeight;
    weight += pixelWeight;
  }
  if (weight === 0 || weight < MIN_COLOURFUL_SHARE * (pixels.length / 4)) return null;
  return `rgb(${Math.round(red / weight)} ${Math.round(green / weight)} ${Math.round(blue / weight)})`;
}
