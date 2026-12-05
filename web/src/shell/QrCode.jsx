import { useMemo } from 'react';
import { qrMatrix, qrPath } from '../lib/qr.js';

/**
 * A QR code drawn as one SVG path (see lib/qr.js): nothing is fetched and nothing leaves the browser.
 * `label` is what a screen reader hears; the same text must also be on the page in a form people can type.
 */
export function QrCode({ value, label = 'QR code', className }) {
  const drawn = useMemo(() => {
    try {
      const modules = qrMatrix(value);
      return { size: modules.length + 8, path: qrPath(modules, 4) };
    } catch {
      return null; // too long to draw: the page still shows the text
    }
  }, [value]);
  if (!drawn) return null;
  return (
    <svg className={className} viewBox={`0 0 ${drawn.size} ${drawn.size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path d={drawn.path} fill="currentColor" />
    </svg>
  );
}
