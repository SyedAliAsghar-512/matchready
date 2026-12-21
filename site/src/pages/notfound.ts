import '../layout';

// GitHub Pages serves this page for unknown paths. Short links like /matchready/squad/K7P29X or
// /matchready/cert/<id> are turned into the real pages with a query string.
const base = import.meta.env.BASE_URL; // "/matchready/"
const rest = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : '';
const m = /^(squad|cert)\/([A-Za-z0-9_-]{4,64})\/?$/.exec(rest);
if (m) {
  const param = m[1] === 'squad' ? 'code' : 'id';
  location.replace(`${base}${m[1]}/?${param}=${encodeURIComponent(m[2])}`);
}
