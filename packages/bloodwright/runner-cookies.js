const maxExpires = 253_402_300_799;

const isLocal = host => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);

function matchesUrl({ domain, path, secure }, { hostname, pathname, protocol }) {
  return (hostname === domain || domain.startsWith('.') && ('.' + hostname).endsWith(domain))
    && (pathname === path || pathname.startsWith(path) && (path.endsWith('/') || pathname[path.length] === '/'))
    && (!secure || protocol === 'https:' || isLocal(hostname));
}

export function filterCookies(cookies, urls = []) {
  const parsed = [urls].flat().map(url => new URL(url));
  return parsed.length ? cookies.filter(cookie => parsed.some(url => matchesUrl(cookie, url))) : cookies;
}

export const fromProtocolCookie = ({ name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey }) => ({
  name, value, domain, path, expires, httpOnly, secure, sameSite: sameSite ?? 'Lax',
  ...(partitionKey && { partitionKey: partitionKey.topLevelSite, _crHasCrossSiteAncestor: partitionKey.hasCrossSiteAncestor }),
});

export function toProtocolCookie({ name, value, url, domain, path, expires, httpOnly, secure, sameSite, partitionKey, _crHasCrossSiteAncestor }) {
  if (!url && !(domain && path)) throw new Error('Cookie should have a url or a domain/path pair');
  if (url && domain) throw new Error('Cookie should have either url or domain');
  if (url && path) throw new Error('Cookie should have either url or path');
  if (expires && (expires < 0 && expires !== -1 || expires > maxExpires)) {
    throw new Error('Cookie should have a valid expires, only -1 or a positive number for the unix timestamp in seconds is allowed');
  }
  if (url) {
    if (url === 'about:blank') throw new Error(`Blank page can not have cookie "${name}"`);
    if (url.startsWith('data:')) throw new Error(`Data URL page can not have cookie "${name}"`);
    const { hostname, pathname, protocol } = new URL(url);
    domain = hostname;
    path = pathname.slice(0, pathname.lastIndexOf('/')) || '/';
    secure = protocol === 'https:';
  }
  return { name, value, url, domain, path, expires, httpOnly, secure, sameSite,
    ...(partitionKey && { partitionKey: { topLevelSite: partitionKey, hasCrossSiteAncestor: _crHasCrossSiteAncestor ?? true } }) };
}

/** Matches cookies by exact or regular expression filters. */
export function cookieFilter({ name, domain, path } = {}) {
  const matches = (filter, value) => filter === undefined
    || (filter instanceof RegExp ? new RegExp(filter).test(value) : filter === value);
  return cookie => matches(name, cookie.name) && matches(domain, cookie.domain) && matches(path, cookie.path);
}
