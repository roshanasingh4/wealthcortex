/**
 * The WealthCortex mark: a rising line that reads as a W, on a rounded tile.
 * It follows the theme (primary tile, primary-text line). `size` is the tile's side in px.
 */
export function Logo({ size = 32, className }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 32 32" role="img" aria-label="WealthCortex">
      <rect width="32" height="32" rx="8" fill="var(--primary)" />
      <path d="M7 11.5l4.5 10L16 13.5l4.5 8L25 10.5" fill="none" stroke="var(--primary-text)" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="25" cy="10.5" r="1.75" fill="var(--accent)" stroke="var(--primary)" strokeWidth="1" />
    </svg>
  );
}
