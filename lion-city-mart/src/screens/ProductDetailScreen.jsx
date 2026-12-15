import { useParams, useNavigate } from '../router';
import { findProduct } from '../data/products';
import { useCart } from '../context/CartContext';
import Button from '../components/Button';

export default function ProductDetailScreen() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { add } = useCart();
  const product = findProduct(id);

  if (!product) return <p>Dish not found.</p>;

  return (
    <div className="detail">
      <div className="detail-emoji">{product.emoji}</div>
      <div>
        <h1>{product.name}</h1>
        <p className="muted">{product.category} · ★ {product.rating}</p>
        <p>{product.description}</p>
        <h2>${product.price.toFixed(2)}</h2>
        <div className="row">
          <Button onClick={() => { add(product); navigate('/cart'); }}>Add to cart</Button>
          <Button variant="secondary" onClick={() => navigate('/products')}>Back to menu</Button>
        </div>
      </div>
    </div>
  );
}
