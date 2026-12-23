import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../app/auth.js';
import { CheckCircle } from './old-icons.js';

export function AccountDeletedPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [finishing, setFinishing] = useState(false);
  async function finish() {
    setFinishing(true);
    await auth.dismissDeletion();
    navigate('/', { replace: true });
  }
  return (
    <main className="completion-page">
      <div className="completion-body">
        <CheckCircle size={72} aria-hidden />
        <h1>账号已注销</h1>
        <p className="hint">
          <span className="phrase">正在删除账号数据。</span>
          <br />
          <span className="phrase">所有设备都已退出登录。</span>
        </p>
        <div className="completion-actions">
          <button className="primary" disabled={finishing} onClick={() => void finish()}>
            好的
          </button>
        </div>
      </div>
    </main>
  );
}
