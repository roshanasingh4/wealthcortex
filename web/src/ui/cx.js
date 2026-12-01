/** Joins class names, skipping anything falsy: cx('a', on && 'b') */
export function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}
