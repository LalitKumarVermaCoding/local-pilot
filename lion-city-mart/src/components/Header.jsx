import { Link } from '../router';
import { useCart } from '../context/CartContext';
import { colors } from '../theme';

export default function Header() {
  const { count, user } = useCart();
  return (
    <header className="header" style={{ background: colors.surface, borderBottom: `1px solid ${colors.border}` }}>
      <Link to="/" className="logo">🦁 Lion City Mart</Link>
      <nav className="nav">
        <Link to="/products">Menu</Link>
        <Link to="/cart">Cart{count > 0 && <span className="badge">{count}</span>}</Link>
        {user ? <Link to="/profile">Hi, {user.name}</Link> : <Link to="/login">Log in</Link>}
        <Link to="/settings">⚙</Link>
      </nav>
    </header>
  );
}
