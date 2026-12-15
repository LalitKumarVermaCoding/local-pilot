import { useState } from 'react';
import ProductCard from '../components/ProductCard';
import { products, categories } from '../data/products';

export default function ProductsScreen() {
  const [category, setCategory] = useState('All');
  const [query, setQuery] = useState('');
  const shown = products.filter((p) =>
    (category === 'All' || p.category === category) &&
    p.name.toLowerCase().includes(query.toLowerCase()));

  return (
    <div>
      <h1>Menu</h1>
      <input className="search" placeholder="Search dishes…" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="chips">
        {categories.map((c) => (
          <button key={c} className={'chip' + (c === category ? ' on' : '')} onClick={() => setCategory(c)}>{c}</button>
        ))}
      </div>
      <div className="grid">
        {shown.map((p) => <ProductCard key={p.id} product={p} />)}
      </div>
      {shown.length === 0 && <p className="muted">No dishes match.</p>}
    </div>
  );
}
