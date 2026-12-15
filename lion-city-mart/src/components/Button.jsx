import { colors, radius } from '../theme';

export default function Button({ children, onClick, variant = 'primary', disabled, type = 'button', style }) {
  const base = {
    border: 'none',
    borderRadius: radius.medium,
    padding: '10px 18px',
    fontSize: 15,
    fontWeight: 600,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.5 : 1,
  };
  const variants = {
    primary: { background: colors.primary, color: '#fff' },
    secondary: { background: colors.surface, color: colors.text, border: `1px solid ${colors.border}` },
    danger: { background: 'transparent', color: colors.primary },
  };
  return (
    <button type={type} onClick={onClick} disabled={disabled} style={{ ...base, ...variants[variant], ...style }}>
      {children}
    </button>
  );
}
