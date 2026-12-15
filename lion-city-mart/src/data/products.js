export const products = [
  { id: 'kaya-toast', name: 'Kaya Toast Set', price: 4.5, category: 'Breakfast', emoji: '🍞', rating: 4.8, description: 'Crispy toast with kaya and butter, two soft-boiled eggs and kopi.' },
  { id: 'chicken-rice', name: 'Hainanese Chicken Rice', price: 6.0, category: 'Lunch', emoji: '🍗', rating: 4.9, description: 'Poached chicken, fragrant rice, chilli and ginger sauce.' },
  { id: 'laksa', name: 'Katong Laksa', price: 7.5, category: 'Lunch', emoji: '🍜', rating: 4.7, description: 'Coconut curry noodle soup with prawns and cockles.' },
  { id: 'chilli-crab', name: 'Chilli Crab', price: 48.0, category: 'Dinner', emoji: '🦀', rating: 4.6, description: 'Mud crab in a sweet and spicy tomato-chilli gravy. Serves two.' },
  { id: 'ice-kacang', name: 'Ice Kacang', price: 3.5, category: 'Dessert', emoji: '🍧', rating: 4.4, description: 'Shaved ice with red beans, jelly, corn and syrup.' },
  { id: 'teh-tarik', name: 'Teh Tarik', price: 1.8, category: 'Drinks', emoji: '🧋', rating: 4.5, description: 'Pulled milk tea, frothy and sweet.' },
];

export const categories = ['All', ...new Set(products.map((p) => p.category))];

export function findProduct(id) {
  return products.find((p) => p.id === id);
}
