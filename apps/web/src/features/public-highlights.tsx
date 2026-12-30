import { useState } from 'react';
import type { PublicHighlights } from '@weiban/contracts';
const kind = { new_work: '作品', event: '公开活动', award: '获奖' };
const phase = { upcoming: '预告', today: '今天', ongoing: '进行中', past: '已结束' };

/** 能放下一整个书名时在书名前换行。超长标题仍可按容器宽度自然折行。 */
function HighlightCopy({ text }: { text: string }) {
  return (
    <p>
      {text
        .split(
          /((?:电视剧|电影|短片|话剧|单曲|专辑|节目|歌曲)?《[^《》\n]+》[，。！？、]?|(?:正式上线|正式播出|正式上映|正式发布|将举办|线上(?:创作)?分享会|发布会|创作分享会|(?:新片)?映后交流会|见面会|演唱会|音乐节|获(?:得)?[\p{Script=Han}]{1,11}?奖|获奖|首映)[，。！？、]?)/u,
        )
        .map((part, i) =>
          i % 2 ? (
            <span key={i} className="phrase">
              {part}
            </span>
          ) : (
            part
          ),
        )}
    </p>
  );
}

export function PublicActivityList({
  data,
  onAsk,
}: {
  data: PublicHighlights;
  onAsk?: (text: string) => void;
}) {
  const [all, setAll] = useState(false);
  if (!data.items.length) return null;
  const items = [...data.items].sort((a, b) => {
    const aPast = a.phase === 'past',
      bPast = b.phase === 'past';
    if (aPast !== bPast) return aPast ? 1 : -1;
    return (aPast ? -1 : 1) * a.startDate.localeCompare(b.startDate);
  });
  const work = items.find((item) => item.kind === 'new_work');
  const shown = all ? items : items.slice(0, 3);
  if (!all && work && !shown.includes(work)) shown[2] = work;
  return (
    <section className="panel timeline-highlights" aria-label="作品与公开活动">
      <div className="timeline-highlight-title">
        <strong>作品与公开活动</strong>
        <small>北京时间</small>
      </div>
      {shown.map((item) => {
        const label = kind[item.kind];
        const state =
          item.phase === 'past'
            ? item.kind === 'event'
              ? phase.past
              : '已发布'
            : phase[item.phase];
        return (
          <article key={item.updateId}>
            <div className="timeline-highlight-date">
              <span>
                {label}
                {item.kind === 'award' ? '' : ' · ' + state}
              </span>
              <span className="highlight-days">
                <time dateTime={item.startDate}>{item.startDate.replaceAll('-', '.')}</time>
                {item.endDate && item.endDate !== item.startDate && (
                  <span className="phrase">
                    {' '}
                    至 <time dateTime={item.endDate}>{item.endDate.replaceAll('-', '.')}</time>
                  </span>
                )}
              </span>
            </div>
            <HighlightCopy text={item.content} />
            <div className="timeline-highlight-actions">
              {item.sourceUrl.startsWith('https://') && (
                <a href={item.sourceUrl} target="_blank" rel="noreferrer noopener">
                  查看出处
                </a>
              )}
              {onAsk && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onAsk('想听你聊聊这次' + label + '，' + item.content)}
                >
                  问问 TA
                </button>
              )}
            </div>
          </article>
        );
      })}
      {items.length > 3 && (
        <button className="text-button" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? '收起' : '查看全部 ' + items.length + ' 条'}
        </button>
      )}
    </section>
  );
}
