import { useState } from 'react';
import { useNavigate } from '../router';
import { useCart } from '../context/CartContext';
import Button from '../components/Button';
import { colors } from '../theme';

export default function LoginScreen() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const { setUser } = useCart();
  const navigate = useNavigate();

  const submit = (e) => {
    e.preventDefault();
    if (!email.includes('@') || password.length < 4) {
      setError('Enter a valid email and a password of at least 4 characters.');
      return;
    }
    setUser({ name: email.split('@')[0], email });
    navigate('/profile');
  };

  return (
    <form className="card login" onSubmit={submit}>
      <h1>Welcome back</h1>
      <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      {error && <p style={{ color: colors.primary }}>{error}</p>}
      <Button type="submit" style={styles.loginButton}>Log in</Button>
    </form>
  );
}

const styles = {
  loginButton: {
    width: '100%',
    backgroundColor: '#333333',
    marginTop: 8,
  },
};
