import { Link } from '../router';

export default function NotFoundScreen() {
  return (
    <div className="empty-state">
      <h1>404</h1>
      <p>This page does not exist.</p>
      <Link to="/">Go home</Link>
    </div>
  );
}
