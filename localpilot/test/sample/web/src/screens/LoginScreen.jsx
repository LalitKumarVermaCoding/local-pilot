import React, { useState } from 'react';
import { colors } from '../theme';

export default function LoginScreen({ onLogin }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  return (
    <div style={styles.container}>
      <h1 style={styles.title}>Welcome back</h1>
      <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" />
      <button style={styles.loginButton} onClick={() => onLogin(email, password)}>
        Log in
      </button>
    </div>
  );
}

const styles = {
  container: { padding: 24, display: 'flex', flexDirection: 'column', gap: 12 },
  title: { fontSize: 28, color: colors.text },
  loginButton: {
    backgroundColor: '#333333',
    color: 'white',
    borderRadius: 8,
    padding: '12px 16px',
  },
};
