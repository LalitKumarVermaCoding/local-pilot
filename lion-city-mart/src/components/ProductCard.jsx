import { Link } from '../router';
import Button from './Button';
import { useCart } from '../context/CartContext';
import { colors, radius } from '../theme';

export default function ProductCard({ product }) {
  const { add } = useCart();
  return (
    <div className="product-card" style={{ background: colors.surface, borderRadius: radius.large, border: `1px solid ${colors.border}` }}>
      <Link to={`/products/${product.id}`} className="product-link">
        <div className="product-emoji">{product.emoji}</div>
        <h3>{product.name}</h3>
      </Link>
      <p className="muted">{product.category} · ★ {product.rating}</p>
      <div className="row">
        <strong>${product.price.toFixed(2)}</strong>
        <Button onClick={() => add(product)}>Add</Button>
      </div>
    </div>
  );
}
