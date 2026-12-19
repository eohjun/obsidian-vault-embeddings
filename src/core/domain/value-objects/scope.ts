// Validate before normalizing. A malformed restriction must never become the root.
function relative(path: string): boolean {
  return typeof path === 'string' && !/[\\:\x00-\x1f]/.test(path) &&
    path.split('/').every(p => !!p && p === p.trim() && p !== '.' && p !== '..');
}

export function inScope(path: string, folder: string, excluded: string[]): boolean {
  if (!relative(path) || !path.endsWith('.md')) return false;
  if (folder !== '') {
    if (typeof folder !== 'string') return false;
    const root = folder.replace(/\/$/, '');
    if (!relative(root) || !path.startsWith(root + '/')) return false;
  }
  return Array.isArray(excluded) && excluded.every(value => {
    if (typeof value !== 'string') return false;
    // Older settings also accepted leading slashes and Windows separators.
    const item = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
    return !item || (relative(item) && path !== item && !path.startsWith(item + '/'));
  });
}
