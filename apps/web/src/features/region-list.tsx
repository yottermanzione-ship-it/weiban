import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  filterRegions,
  normalizeRegion,
  openRegion,
  type RegionBranch,
} from '../data/region-atlas.js';
import { PickRow, PushLayer } from './edit-page.js';
import { MenuRow } from './shell-kit.js';
import { SearchField } from './search-field.js';
import './region-list.css';

type Selection = {
  index: number;
  current: string;
  pending?: boolean;
  error?: string;
  onPick: (city: string) => void;
};
export function RegionList({ code, ...props }: Selection & { code?: string }) {
  const { index } = props;
  const [data, setData] = useState<RegionBranch>();
  const [rev, retry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setData(undefined);
    void openRegion(index, code)
      .then((x) => {
        if (active) setData(x);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [code, index, rev]);
  if (failed)
    return (
      <div className="action-footer state-retry">
        <p role="alert">地区列表读取失败</p>
        <button className="primary" onClick={() => retry((x) => x + 1)}>
          重新加载
        </button>
      </div>
    );
  if (!data)
    return (
      <p className="empty" role="status">
        正在读取地区…
      </p>
    );
  return <RegionLevel {...props} data={data} root={!code} />;
}

function RegionLevel({ data, root, ...props }: Selection & { data: RegionBranch; root?: boolean }) {
  const { index, current, pending, error, onPick } = props;
  const [next, setNext] = useState<RegionBranch>();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(60);
  const search = normalizeRegion(useDeferredValue(query));
  const china = index === 0;
  const province = china && !root;
  const countries = root && !china;
  const nested = useMemo(() => new Map(data.children.map((c) => [c.title, c])), [data]);
  const branches = province
    ? []
    : data.children.filter(
        (c) => !search || normalizeRegion(c.title + ' ' + (c.keywords ?? '')).includes(search),
      );
  const rows = useMemo(() => {
    if (!search && china && root) return [];
    let all = data.choices;
    if (province && search) all = all.concat(data.children.flatMap((c) => c.choices));
    return filterRegions(all, search);
  }, [data, search, china, root, province]);
  const chooser = (record: RegionBranch) => (
    <MenuRow
      key={record.title}
      label={record.title}
      onClick={() => setNext(record)}
      disabled={pending}
    />
  );
  const specials = countries && index === 2 && !search ? branches.slice(0, 2) : [];
  const others = branches.slice(specials.length);
  const input = (v: string) => {
    setQuery(v);
    setLimit(60);
  };
  const selectRows = rows.length > 0 && (
    <div role="radiogroup" aria-label="地区" className="edit-group region-list">
      {rows.slice(0, limit).map((choice, i) => {
        const child = province ? nested.get(choice.label) : undefined;
        const sub = china && !root && choice.hint === data.title ? '' : choice.hint;
        return (
          <div key={choice.value + ':' + i} className="region-option">
            <PickRow
              label={
                <span className="region-description">
                  <span>{choice.label}</span>
                  {sub && <small>{sub}</small>}
                </span>
              }
              checked={
                choice.value === current ||
                (china && choice.label.endsWith('市') && choice.value.slice(0, -1) === current)
              }
              disabled={pending}
              onClick={() => onPick(choice.value)}
            />
            {child && (
              <button
                type="button"
                className="text-button region-sub"
                aria-label={choice.label + '的区县'}
                disabled={pending}
                onClick={() => setNext(child)}
              >
                区县
              </button>
            )}
          </div>
        );
      })}
      {rows.length > limit && (
        <button
          type="button"
          className="region-more text-button"
          onClick={() => setLimit((n) => n + 100)}
        >
          查看更多
        </button>
      )}
    </div>
  );
  return (
    <>
      <div className="region-find search-strip">
        <SearchField
          placeholder={china ? '搜索省、市或区县' : countries ? '搜索国家或地区' : '搜索地区或城市'}
          value={query}
          onClear={() => input('')}
          onChange={(e) => input(e.target.value)}
        />
      </div>
      {error && !next && (
        <p className="error page-note" role="alert">
          {error}
        </p>
      )}
      {!!specials.length && <div className="edit-group region-list">{specials.map(chooser)}</div>}
      {countries && selectRows}
      {!!others.length && (
        <>
          {!china && !!rows.length && (
            <h2 className="edit-section">{countries ? '国家和地区' : '按地区查找'}</h2>
          )}
          <div className="edit-group region-list">{others.map(chooser)}</div>
        </>
      )}
      {!countries && selectRows}
      {!branches.length && !rows.length && <p className="empty">没有找到相关地区</p>}
      {root || data.title === '新加坡' ? (
        <p className="hint page-note region-credit">
          <a href="/regions/v1/NOTICE.txt" target="_blank" rel="noopener noreferrer">
            {data.title === '新加坡' ? '新加坡市区重建局 · 地区数据来源' : '地区数据来源'}
          </a>
        </p>
      ) : null}
      {next && (
        <PushLayer
          title={next.title}
          onClose={() => {
            if (!pending) setNext(undefined);
          }}
        >
          {next.code ? (
            <RegionList {...props} code={next.code} />
          ) : (
            <RegionLevel {...props} data={next} />
          )}
        </PushLayer>
      )}
    </>
  );
}
