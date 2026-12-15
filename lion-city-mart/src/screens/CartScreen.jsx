import { useCart } from '../context/CartContext';
import { useNavigate } from '../router';
import Button from '../components/Button';

export default function CartScreen() {
  const { items, remove, setQty, total, clear, user } = useCart();
  const navigate = useNavigate();

  if (items.length === 0) {
    return (
      <div className="empty-state">
        <p>Your cart is empty.</p>
        <Button onClick={() => navigate('/products')}>See the menu</Button>
      </div>
    );
  }

  const checkout = () => {
    if (!user) { navigate('/login'); return; }
    alert(`Order placed! Total $${total.toFixed(2)}`);
    clear();
  };

  return (
    <div>
      <h1>Your cart</h1>
      <ul className="cart-list">
        {items.map(({ product, qty }) => (
          <li key={product.id} className="cart-item">
            <span>{product.emoji} {product.name}</span>
            <span className="qty">
              <button onClick={() => setQty(product.id, qty - 1)}>−</button>
              {qty}
              <button onClick={() => setQty(product.id, qty + 1)}>+</button>
            </span>
            <span>${(product.price * qty).toFixed(2)}</span>
            <Button variant="danger" onClick={() => remove(product.id)}>Remove</Button>
          </li>
        ))}
      </ul>
      <div className="row total">
        <strong>Total: ${total.toFixed(2)}</strong>
        <Button onClick={checkout}>Checkout</Button>
      </div>
    </div>
  );
}
