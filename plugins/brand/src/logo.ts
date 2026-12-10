/**
 * Default monochrome minimalist fish + MyGO!!!!! five-color exclamation marks brand SVG.
 * @module @dsh-mygo/dsh-brand/logo
 */

export const DEFAULT_BRAND_NAME = 'DSH MyGo'

export const DEFAULT_BRAND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B0D11"/>
      <stop offset="100%" stop-color="#181B22"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.06"/>
    </linearGradient>
    <linearGradient id="fish" x1="15%" y1="12%" x2="90%" y2="88%">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="70%" stop-color="#ECEFF4"/>
      <stop offset="100%" stop-color="#CFD5DF"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#bg)"/>
  <rect x="5" y="5" width="118" height="118" rx="27" fill="none" stroke="url(#rim)" stroke-width="1.5"/>
  <path d="M22 57 C24 40, 44 29, 66 33 C76 35, 83 43, 89 51 C95 43, 102 37, 109 35 C106 45, 102 51, 97 56 C102 61, 106 67, 109 77 C101 75, 95 69, 89 61 C82 73, 67 81, 49 80 C33 79, 22 70, 22 57 Z" fill="url(#fish)"/>
  <path d="M50 57 C56 65, 68 68, 77 63" fill="none" stroke="#0F1116" stroke-width="4.5" stroke-linecap="round"/>
  <circle cx="38" cy="52" r="3.8" fill="#0E1015"/>
  <circle cx="36.8" cy="50.8" r="1.1" fill="#FFFFFF"/>
  <g transform="skewX(-9)">
    <rect x="53.2" y="91" width="4.6" height="8" rx="2.3" fill="#77B3D4"/>
    <circle cx="55.5" cy="103.5" r="2.2" fill="#77B3D4"/>
    <rect x="65.2" y="89" width="4.6" height="10" rx="2.3" fill="#EC7D95"/>
    <circle cx="67.5" cy="103.5" r="2.2" fill="#EC7D95"/>
    <rect x="77.2" y="87" width="4.6" height="12" rx="2.3" fill="#63C77C"/>
    <circle cx="79.5" cy="103.5" r="2.2" fill="#63C77C"/>
    <rect x="89.2" y="89" width="4.6" height="10" rx="2.3" fill="#EBC668"/>
    <circle cx="91.5" cy="103.5" r="2.2" fill="#EBC668"/>
    <rect x="101.2" y="91" width="4.6" height="8" rx="2.3" fill="#7E78B8"/>
    <circle cx="103.5" cy="103.5" r="2.2" fill="#7E78B8"/>
  </g>
</svg>`

export function svgToDataUri(svg: string): string {
  const trimmed = svg.trim()
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`
}
