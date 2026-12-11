// In-page helper: Headers/Map/URLSearchParams -> object, Set -> array, DOM node -> HTML excerpt,
// Response -> a hint to read its body, other class instances that JSON shows as {} -> [ClassName].
// A cross-origin Window throws on any property read: it shows as [Window].
export const NORM = `const norm = (v) => { try { return norm1(v); } catch { return '[Window]'; } };
const norm1 = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) return v;
  if (typeof Node !== 'undefined' && v instanceof Node) return (v.outerHTML || v.textContent || '').slice(0, 2000);
  if (typeof Response !== 'undefined' && v instanceof Response) return '[Response ' + v.status + ' ' + v.url + '] read the body in the same eval: (await r.json()) or (await r.text())';
  let json; try { json = JSON.stringify(v); } catch { return '[' + (v.constructor?.name || 'object') + ']'; }
  if (json !== '{}') return v;
  if (typeof v[Symbol.iterator] === 'function') { const a = [...v]; return a.every((e) => Array.isArray(e) && e.length === 2) ? Object.fromEntries(a) : a; }
  return '[' + (v.constructor?.name || 'object') + ']';
};`;
