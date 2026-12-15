import { useState } from 'react';

export default function SettingsScreen() {
  const [notifications, setNotifications] = useState(true);
  const [language, setLanguage] = useState('en');

  return (
    <div className="card">
      <h1>Settings</h1>
      <label className="toggle">
        <input type="checkbox" checked={notifications} onChange={(e) => setNotifications(e.target.checked)} />
        Order notifications
      </label>
      <label>
        Language
        <select value={language} onChange={(e) => setLanguage(e.target.value)}>
          <option value="en">English</option>
          <option value="zh">中文</option>
          <option value="ms">Bahasa Melayu</option>
          <option value="ta">தமிழ்</option>
        </select>
      </label>
    </div>
  );
}
