import React from 'react';
import { colors } from '../theme';

export function HomeScreen({ user }) {
  return (
    <main style={{ padding: 16, background: colors.background }}>
      <h2>Hello {user.name}</h2>
      <p>Your orders will appear here.</p>
    </main>
  );
}
