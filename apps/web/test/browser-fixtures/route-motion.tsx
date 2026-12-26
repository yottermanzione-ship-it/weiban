import { createRoot } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { RouteMotion } from '../../src/features/route-motion.js';
import '../../src/app/common-fixes.css';

function Detail() {
  const navigate = useNavigate();
  return (
    <main>
      <h1>详情页</h1>
      <label>
        备注
        <input />
      </label>
      <button type="button" onClick={() => navigate(-1)}>
        返回
      </button>
    </main>
  );
}

function Fixture() {
  const location = useLocation();
  return (
    <RouteMotion>
      <Routes location={location}>
        <Route
          path="/"
          element={
            <main>
              <h1>列表</h1>
              <Link to="/detail">打开详情</Link>
            </main>
          }
        />
        <Route path="/detail" element={<Detail />} />
      </Routes>
    </RouteMotion>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <Fixture />
  </MemoryRouter>,
);
