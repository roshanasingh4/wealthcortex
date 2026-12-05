// "Chrome on macOS" from a User-Agent header, for the list of signed-in devices. A hint for the person
// reading the list, not something to rely on: the header is whatever the browser chose to send.

const BROWSERS = [
  [/\bEdg(?:e|A|iOS)?\/[\d.]+/, 'Edge'],
  [/\bOPR\/[\d.]+|\bOpera\b/, 'Opera'],
  [/\bFirefox\/[\d.]+|\bFxiOS\/[\d.]+/, 'Firefox'],
  [/\bSamsungBrowser\/[\d.]+/, 'Samsung Internet'],
  [/\bChrome\/[\d.]+|\bCriOS\/[\d.]+/, 'Chrome'],
  [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];
const SYSTEMS = [
  [/\biPhone\b/, 'iPhone'],
  [/\biPad\b/, 'iPad'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bLinux\b/, 'Linux'],
];

const first = (table, text) => (table.find(([pattern]) => pattern.test(text)) || [])[1] || null;

/** describeDevice('Mozilla/5.0 (Macintosh; ...) Chrome/126 Safari/537.36') -> 'Chrome on macOS' */
export function describeDevice(userAgent) {
  const text = String(userAgent || '').trim();
  if (!text) return 'Unknown device';
  const browser = first(BROWSERS, text);
  const system = first(SYSTEMS, text);
  if (browser && system) return `${browser} on ${system}`;
  if (browser || system) return browser || system;
  // A script or another program: its own name is the most useful thing to show.
  return text.split(/[\s/(]/)[0].slice(0, 40) || 'Unknown device';
}
