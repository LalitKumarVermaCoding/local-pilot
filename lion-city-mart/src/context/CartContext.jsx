import { createContext, useContext, useState } from 'react';

const CartContext = createContext(null);

export function CartProvider({ children }) {
  const [items, setItems] = useState([]); // [{ product, qty }]
  const [user, setUser] = useState(null);

  const add = (product) => setItems((list) => {
    const hit = list.find((i) => i.product.id === product.id);
    return hit ? list.map((i) => (i === hit ? { ...i, qty: i.qty + 1 } : i)) : [...list, { product, qty: 1 }];
  });
  const remove = (id) => setItems((list) => list.filter((i) => i.product.id !== id));
  const setQty = (id, qty) => setItems((list) => list.map((i) => (i.product.id === id ? { ...i, qty: Math.max(1, qty) } : i)));
  const clear = () => setItems([]);
  const count = items.reduce((n, i) => n + i.qty, 0);
  const total = items.reduce((n, i) => n + i.qty * i.product.price, 0);

  return (
    <CartContext.Provider value={{ items, add, remove, setQty, clear, count, total, user, setUser }}>
      {children}
    </CartContext.Provider>
  );
}

export const useCart = () => useContext(CartContext);
