import { useCart } from '../context/CartContext';
import { useNavigate } from '../router';
import Button from '../components/Button';

export default function ProfileScreen() {
  const { user, setUser } = useCart();
  const navigate = useNavigate();

  if (!user) {
    return (
      <div className="empty-state">
        <p>You are not logged in.</p>
        <Button onClick={() => navigate('/login')}>Log in</Button>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>{user.name}</h1>
      <p className="muted">{user.email}</p>
      <h3>Past orders</h3>
      <p className="muted">No orders yet.</p>
      <Button variant="secondary" onClick={() => { setUser(null); navigate('/'); }}>Log out</Button>
    </div>
  );
}
