// Tiny router with the same API as react-router (Routes, Route, Link, useNavigate, useParams),
// so the site needs no npm packages.
import { createContext, useContext, useEffect, useState, Children } from 'react';

const RouterContext = createContext({ path: '/', params: {}, navigate: () => {} });

export function BrowserRouter({ children }) {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = (to) => {
    window.history.pushState({}, '', to);
    setPath(to);
    window.scrollTo(0, 0);
  };
  return <RouterContext.Provider value={{ path, params: {}, navigate }}>{children}</RouterContext.Provider>;
}

function match(pattern, path) {
  if (pattern === '*') return {};
  const p = pattern.split('/').filter(Boolean);
  const u = path.split('/').filter(Boolean);
  if (p.length !== u.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(u[i]);
    else if (p[i] !== u[i]) return null;
  }
  return params;
}

export function Routes({ children }) {
  const ctx = useContext(RouterContext);
  for (const child of Children.toArray(children)) {
    const params = match(child.props.path, ctx.path);
    if (params) return <RouterContext.Provider value={{ ...ctx, params }}>{child.props.element}</RouterContext.Provider>;
  }
  return null;
}

export function Route() { return null; }

export function Link({ to, children, className, style }) {
  const { navigate, path } = useContext(RouterContext);
  const active = path === to;
  return (
    <a href={to} className={(className || '') + (active ? ' active' : '')} style={style}
      onClick={(e) => { e.preventDefault(); navigate(to); }}>
      {children}
    </a>
  );
}

export const useNavigate = () => useContext(RouterContext).navigate;
export const useParams = () => useContext(RouterContext).params;
export const useLocation = () => ({ pathname: useContext(RouterContext).path });
