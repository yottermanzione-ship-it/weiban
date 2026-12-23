import { useId, type ReactNode } from 'react';

type Palette = readonly [string, string, string, string];
// Miniature enamel illustrations. Locked and earned use the same motif so the collection is recognisable at a glance.
const palettes: Record<string, Palette> = {
  acquaintance: ['#fff0cc', '#ffbf6e', '#d8624d', '#813d4f'],
  chat_call: ['#dfedff', '#7cc5ee', '#4677c8', '#244675'],
  group_moments: ['#d8f5e3', '#7bd3b6', '#269a86', '#23585f'],
  collect: ['#eee2ff', '#bc9bea', '#9162bf', '#503f86'],
  anniversary: ['#ffe8e7', '#fb9da0', '#d8557f', '#7e446b'],
  play: ['#ffecd5', '#f8b369', '#d66b3f', '#754334'],
};

const star = 'M0-9 2-3 9 0 2 2 0 9-2 2-9 0-2-3Z';
function Gem({ x, y, r = 1 }: { x: number; y: number; r?: number }) {
  return <path transform={`translate(${x},${y}) scale(${r})`} d={star} fill="#ffe183" />;
}
function Emblem({
  no,
  ink,
  shade,
  tint,
}: {
  no: number;
  ink: string;
  shade: string;
  tint: string;
}): ReactNode {
  const white = '#fffdf1',
    gold = '#ffc95b';
  const pen = {
    stroke: ink,
    strokeWidth: 2.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    fill: 'none',
  } as const;
  const heart = (
    <path
      d="M36 50C27 43 20 38 20 30a8.5 8.5 0 0 1 16-4 8.5 8.5 0 0 1 16 4C52 38 45 43 36 50Z"
      fill="#fa6575"
    />
  );
  const letter = (
    <>
      <rect x="15" y="24" width="42" height="27" rx="4" fill={white} />
      <path d="m15 49 17-14h8l17 14Z" fill="#ffdf9b" />
      <path
        d="m16 26 20 14 20-14"
        fill="#fff4d7"
        stroke={ink}
        strokeOpacity=".45"
        strokeWidth="2"
      />
    </>
  );
  const photo = (
    <>
      <rect x="17" y="18" width="38" height="37" rx="4" fill={white} />
      <path d="M21 22H51V45H21Z" fill="#71cdd4" />
      <circle cx="42" cy="28" r="4" fill="#ffedaa" />
      <path d="M21 45V39l10-9 8 8 6-4 6 5v6Z" fill={shade} />
      <path d="m21 45 11-6 9 2 10-2v6Z" fill={ink} opacity=".5" />
    </>
  );
  const paw = (
    <g fill={white}>
      <path d="M36 32c-5 0-6 4-11 9s0 14 6 11q5-3 10 0c6 3 11-6 6-11s-6-9-11-9" />
      {[
        [20, 31],
        [30, 23],
        [42, 23],
        [52, 31],
      ].map(([x, y], i) => (
        <ellipse key={i} cx={x} cy={y} rx="4.5" ry="5.5" />
      ))}
    </g>
  );
  const penArt = (
    <g transform="rotate(37,36,36)">
      <rect x="31" y="12" width="11" height="38" rx="3" fill="#ffd06c" />
      <path d="M31 49h11l-5.5 11Z" fill={white} />
      <path d="m33 54 3.5 7L40 54Z" fill={ink} />
      <path d="M31 16h11v6H31Z" fill="#fa7f72" />
    </g>
  );
  switch (no) {
    case 1:
      return (
        <>
          {letter}
          <g transform="translate(19 19) scale(.48)">{heart}</g>
        </>
      );
    case 2:
      return (
        <>
          <path d="M38 18C10 16 9 45 23 48l-3 8 14-6C61 55 70 20 38 18" fill={white} />
          {[26, 36, 46].map((x) => (
            <circle key={x} cx={x} cy={35} r="3" fill={shade} />
          ))}
        </>
      );
    case 3:
      return (
        <>
          <rect x="16" y="19" width="40" height="35" rx="5" fill={white} />
          <rect x="31" y="15" width="10" height="8" rx="3" fill={gold} />
          <circle cx="28" cy="32" r="5" fill={tint} />
          <path d="M20 46q8-18 16 0Z" fill={shade} />
          <path d="M40 32h10M40 41h7" {...pen} />
        </>
      );
    case 4:
      return (
        <>
          {[21, 51, 36].map((x, i) => (
            <g
              key={x}
              fill={i === 2 ? white : '#ffcf75'}
              transform={`translate(${x},${i === 2 ? 28 : 33})`}
            >
              <circle r={i === 2 ? 8 : 6} />
              <path d="M-11 19q1-11 11-11t11 11Z" />
            </g>
          ))}
        </>
      );
    case 5:
      return (
        <>
          <path {...pen} d="M23 15v43M16 58h14" />
          <path d="M25 17c11 10 23-6 32 3L51 29l5 8c-13-6-18 8-31 1Z" fill={white} />
          <Gem x={39} y={29} r={0.86} />
        </>
      );
    case 6:
      return (
        <>
          <path d="M16 32 57 16 45 55 32 42 25 50l1-12Z" fill={white} />
          <path d="M26 38 57 16 32 42l-7 8Z" fill={tint} />
          <Gem x={21} y={21} r={0.65} />
        </>
      );
    case 7:
      return (
        <>
          <rect x="24" y="12" width="25" height="46" rx="6" fill={white} />
          <rect x="27" y="18" width="19" height="30" rx="2" fill={shade} />
          <circle cx="36" cy="53" r="2" fill={ink} />
          <Gem x={37} y={32} />
          <path d="M16 22q-6 12 0 23M56 22q6 12 0 23" {...pen} stroke={white} />
        </>
      );
    case 8:
      return (
        <>
          <rect x="17" y="16" width="33" height="40" rx="4" fill={white} />
          <path d="M21 25h-5m5 10h-5m5 10h-5M29 26h13M29 34h10" {...pen} />
          <g transform="translate(21 16) scale(.7)">{penArt}</g>
        </>
      );
    case 9:
      return <g transform="rotate(-8 36 36)">{photo}</g>;
    case 10:
      return (
        <>
          <rect x="28" y="13" width="16" height="30" rx="8" fill={white} />
          <path
            d="M21 34a15 15 0 0 0 30 0M36 50v7m-9 0h18"
            {...pen}
            stroke={white}
            strokeWidth="4"
          />
          <path d="M29 24h7m-7 6h7" {...pen} stroke={tint} />
          <Gem x={53} y={22} r={0.62} />
        </>
      );
    case 11:
      return (
        <>
          <path d="M17 41v-8a19 19 0 1 1 38 0v8" {...pen} stroke={white} strokeWidth="5" />
          <rect x="14" y="33" width="12" height="20" rx="6" fill={white} />
          <rect x="46" y="33" width="12" height="20" rx="6" fill={white} />
          <path d="M38 40V25l6-1M31 40h7" {...pen} />
          <circle cx="33" cy="41" r="4" fill={gold} />
        </>
      );
    case 12:
    case 13:
      return (
        <>
          <path
            d="M27 16q-4-3-10 4C9 35 35 61 49 55q12-5 7-10l-8-7q-4-3-10 4-6-1-10-10 6-7 3-10Z"
            fill={white}
          />
          <path
            {...pen}
            stroke={gold}
            strokeWidth="3"
            d={no === 12 ? 'M42 29l11-11M42 18h11v11' : 'M53 18 42 29h11M42 29V18'}
          />
        </>
      );
    case 14:
      return (
        <>
          <path d="M12 30q24-12 48 0l-6 12H18Z" fill={gold} />
          <path d="M13 32q2 23 23 23t23-23Z" fill={white} />
          <path d="M15 34h42M23 17q-4 4 0 7M36 12q-5 5 0 9M49 17q-4 4 0 7" {...pen} />
        </>
      );
    case 15:
      return (
        <g transform="rotate(-15 36 36)">
          <path d="M13 21h46v9q-9 6 0 12v9H13v-9q9-6 0-12Z" fill={white} />
          <path d="M43 23v26" {...pen} strokeDasharray="2 5" />
          <Gem x={31} y={36} r={1.14} />
        </g>
      );
    case 16:
      return (
        <>
          <path d="M16 22h9l4-6h15l4 6h9q4 0 4 5v21q0 5-5 5H16q-5 0-5-5V27q0-5 5-5" fill={white} />
          <circle cx="36" cy="37" r="12" fill={shade} />
          <circle cx="36" cy="37" r="8" fill={ink} />
          <circle cx="33" cy="34" r="3" fill="#b8eefd" />
          <circle cx="54" cy="28" r="2" fill="#fd726c" />
        </>
      );
    case 17:
      return (
        <>
          <path d="M15 53h28" {...pen} stroke={white} />
          {penArt}
        </>
      );
    case 18:
      return (
        <>
          <circle cx="36" cy="36" r="21" fill={white} />
          {heart}
          <Gem x={48} y={19} r={0.83} />
        </>
      );
    case 19:
      return (
        <>
          <path d="M23 14h26v44L36 47 23 58Z" fill={white} />
          <Gem x={36} y={30} r={1.08} />
        </>
      );
    case 20:
      return (
        <>
          <rect x="20" y="18" width="32" height="39" rx="8" fill={white} />
          <rect x="22" y="13" width="28" height="8" rx="3" fill={gold} />
          <path d="M24 35h24v12q0 6-6 6H30q-6 0-6-6Z" fill={tint} />
          <Gem x={36} y={37} r={1.1} />
        </>
      );
    case 21:
      return (
        <>
          {photo}
          <path d="M50 18h10v10M43 35l17-17" {...pen} stroke={ink} strokeWidth="3" />
        </>
      );
    case 22:
      return (
        <>
          <g transform="rotate(-16 36 36)">
            <rect x="13" y="21" width="32" height="37" rx="3" fill={gold} />
          </g>
          <g transform="translate(10 -2) rotate(10 36 36) scale(.95)">{photo}</g>
        </>
      );
    case 23:
      return (
        <>
          <path d="M36 23q-12-7-25-4v32q12-3 25 3 12-6 25-3V19q-14-3-25 4Z" fill={white} />
          <path d="M36 23v30M18 28l12 3M18 36l9 2" {...pen} stroke={tint} />
          <Gem x={48} y={34} r={0.95} />
        </>
      );

    case 24:
    case 25:
      return (
        <>
          <rect x="16" y="17" width="40" height="38" rx="6" fill={white} />
          <path {...pen} d="M26 13v9m20-9v9M17 27h38" />
          <path
            {...pen}
            stroke={shade}
            strokeWidth="4"
            d={no === 24 ? 'M29 34h14L35 48' : 'M25 39l8 7 13-12'}
          />
          {no === 25 && <Gem x={53} y={48} />}
        </>
      );
    case 26:
      return (
        <>
          <path d="M16 32q20-11 40 0v20H16Z" fill="#ffab79" />
          <path d="M16 42h40v5H16Z" fill={white} />
          <path d="M14 34q0-8 22-8t22 8q-5 8-12 1-9 9-19 0-8 8-13-1Z" fill={white} />
          <rect x="34" y="17" width="4" height="10" fill={ink} />
          <path d="M36 8Q24 21 36 21Q46 21 36 8Z" fill="#ffe08c" />
          <path {...pen} d="M12 53h48" />
        </>
      );
    case 27:
      return (
        <>
          <path d="M34 14c-17 20 3 41 23 29A22 22 0 1 1 34 14Z" fill={white} />
          <Gem x={45} y={26} />
        </>
      );
    case 28:
      return (
        <>
          <circle cx="36" cy="36" r="21" fill="#fff1b6" />
          <circle cx="30" cy="27" r="5" fill={gold} />
          <circle cx="44" cy="46" r="3" fill={gold} />
          <Gem x={52} y={20} />
          <Gem x={17} y={46} r={0.68} />
        </>
      );
    case 29:
      return paw;
    case 30:
      return (
        <>
          <g transform="translate(0 7) scale(.75)">{paw}</g>
          <path d="M48 53V19m-9 8 9-9 9 9" {...pen} stroke={white} strokeWidth="4" />
        </>
      );
    case 31:
      return (
        <>
          <path d="M35 10L42 25 59 28 47 41 50 57 35 49 20 57 23 41 11 28 28 25Z" fill={white} />
          <path d="m27 36 6 6 13-14" {...pen} strokeWidth="3.5" stroke={shade} />
        </>
      );
    case 32:
      return (
        <>
          <path d="M14 36Q14 15 38 15C65 15 67 55 39 54L22 59 25 50Q14 46 14 36" fill={white} />
          <path d="M29 30a8 7 0 1 1 13 4q-6 3-6 5" {...pen} stroke={shade} strokeWidth="4" />
          <circle cx="36" cy="46" r="2.5" fill={shade} />
        </>
      );
    case 33:
      return (
        <>
          <g transform="rotate(-12 36 36)">{letter}</g>
          <Gem x={48} y={23} />
        </>
      );
    case 34:
      return (
        <>
          <path d="M21 16H51Q50 29 39 35Q50 42 51 55H21Q22 42 33 35Q22 29 21 16Z" fill={white} />
          <path d="M27 24H45L36 34ZM25 52 36 42 47 52Z" fill={gold} />
          <path d="M18 15h36M18 56h36" {...pen} strokeWidth="4" />
        </>
      );
    default:
      return <Gem x={36} y={36} r={2.4} />;
  }
}
export function AwardArt({ group, no }: { group: string; no: number }) {
  const [pale, light, dark, ink] = palettes[group] ?? palettes.collect!;
  const paint = useId().replace(/:/g, '');
  return (
    <svg viewBox="0 0 76 82" width="76" height="82" className="award-art" aria-hidden="true">
      <defs>
        <linearGradient id={paint} x2="0" y2="1">
          <stop stopColor={light} />
          <stop offset="1" stopColor={dark} />
        </linearGradient>
      </defs>
      <path d="m18 52-6 25 14-3 8 8 4-21 7 21 7-8 13 3-8-25" fill={dark} />
      <circle cx="38" cy="37" r="35" fill={pale} />
      <circle cx="38" cy="37" r="30.5" fill={`url(#${paint})`} />
      <circle
        cx="38"
        cy="37"
        r="28"
        fill="none"
        stroke="#fff"
        opacity=".55"
        strokeWidth="1.4"
        strokeDasharray="1 4"
      />
      <g transform="translate(5 4) scale(.92)">
        <Emblem no={no} ink={ink} shade={dark} tint={light} />
      </g>
      <Gem x={61} y={17} r={0.62} />
    </svg>
  );
}
