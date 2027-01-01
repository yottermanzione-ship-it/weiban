/**
 * 年度回忆自动展示（面向注册满一个自然月以上的全部用户，不限会员、不消耗积分）。
 *
 * 产品边界：只在 App 外壳挂这一个组件。登录后在后台问服务器「有没有已经生成、我还没看过的那一份」，
 * 有就直接弹出**完整**回顾（可关闭）。关掉即确认看过，之后不再自动弹。
 *
 * 刻意没有：独立页面 / 路由、「我 · 服务 · 记忆」入口、年度列表、按年份查询、手动生成按钮。
 * 服务端按用户时区在当地年终完整结算后才生成，客户端改日期也提前拿不到（只认服务器写过的行）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { RecapEndpoints, type AnnualRecap } from '@weiban/contracts';
import { api } from '../data/client.js';
import { useUpdates } from '../data/updates.js';
import { Dialog } from './toast.js';
import './recap.css';

function MessageCalendar({ months }: { months: AnnualRecap['stats']['monthlyUserMessages'] }) {
  const [selected, setSelected] = useState<number | null>(null);
  const peak = Math.max(...months.map((entry) => entry.count));
  if (peak <= 0) return null;
  const current =
    months.find((entry) => entry.month === selected) ??
    months.find((entry) => entry.count === peak)!;
  return (
    <figure className="year-recap-calendar">
      <figcaption>
        <span>每月发出的消息</span>
        <output>
          {current.month} 月 · {current.count} 条
        </output>
      </figcaption>
      <ol aria-label="选择月份查看发出的消息数">
        {months.map(({ month, count }) => (
          <li key={month}>
            <label>
              <input
                type="radio"
                name="recap-month"
                aria-label={`${month} 月，${count} 条`}
                value={month}
                checked={month === current.month}
                onChange={() => setSelected(month)}
              />
              <span aria-hidden="true">
                {count > 0 && <i style={{ height: (100 * count) / peak + '%' }} />}
              </span>
              <small aria-hidden="true">{month}</small>
            </label>
          </li>
        ))}
      </ol>
    </figure>
  );
}

export function RecapAutoShow() {
  const navigate = useNavigate();
  const [recap, setRecap] = useState<AnnualRecap | null>(null);
  // 已经弹过 / 已确认的那一份不再重复弹（同一会话里实时更新可能再来一次）。
  const consumed = useRef(new Set<string>());

  const load = useCallback(() => {
    void api
      .call(RecapEndpoints.pending, { networkOnly: true })
      .then((result) => {
        if (!result.recap || consumed.current.has(result.recap.recapId)) return;
        setRecap(result.recap);
      })
      // 未登录 / 网络失败都安静跳过：年度回忆不该打扰聊天。
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useUpdates((update) => {
    if (update.type !== 'data.changed') return;
    const section = (update.data as { section?: string } | undefined)?.section;
    if (section === 'recap') load();
  });

  if (!recap) return null;

  function close() {
    if (!recap) return;
    consumed.current.add(recap.recapId);
    setRecap(null);
    // 确认看过：失败也不弹错误（下次打开还会看到，不会丢）。
    void api.call(RecapEndpoints.markSeen).catch(() => undefined);
  }

  const topCharacter = recap.stats.topCharacters[0] ?? null;

  return (
    <Dialog
      manageFocus
      title={`${recap.year} 年度回忆`}
      actions={[
        ...(topCharacter
          ? [
              {
                label: '去看看年度来信',
                onClick: () => {
                  const target = topCharacter.characterId;
                  close();
                  navigate(`/characters/${target}/annual-letter`);
                },
              },
            ]
          : []),
        { label: '收下', tone: 'primary' as const, onClick: close },
      ]}
    >
      <div className="year-recap">
        <MessageCalendar key={recap.recapId} months={recap.stats.monthlyUserMessages} />
        {recap.lines.map((line, index) => (
          <p key={`${index}-${line}`}>{line}</p>
        ))}
        <details>
          <summary>回忆从哪天开始？</summary>
          <small>{recap.cutoffNote}</small>
          {recap.caveat && <small>{recap.caveat}</small>}
        </details>
      </div>
    </Dialog>
  );
}
