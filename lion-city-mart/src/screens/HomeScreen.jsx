import { Link } from '../router';
import ProductCard from '../components/ProductCard';
import Button from '../components/Button';
import { products } from '../data/products';
import { colors } from '../theme';

export default function HomeScreen() {
  const featured = products.slice(0, 3);
  return (
    <div>
      <section className="hero" style={{ background: colors.primary }}>
        <h1>Hawker favourites, delivered.</h1>
        <p>Order from the best stalls in town.</p>
        <Link to="/products"><Button variant="secondary">Browse the menu</Button></Link>
      </section>
      <h2>Today's picks</h2>
      <div className="grid">
        {featured.map((p) => <ProductCard key={p.id} product={p} />)}
      </div>
    </div>
  );
}
