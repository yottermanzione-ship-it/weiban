import { useId } from 'react';

/** 48 单位小画布。大轮廓用白色，点缀色只用于区分功能的细节。 */
const artwork = {
  reminders: [
    '#62C8FF',
    '#2361DE',
    <g transform="rotate(12 24 24)">
      <path fill="#FFD271" d="M19 32h10a5 5 0 0 1-10 0" />
      <path d="M21 13a3 3 0 1 1 6 0q7 2 7 11l3 5q1 3-3 3H14q-4 0-3-3l3-5q0-9 7-11" />
      <path stroke="#98D6FF" strokeWidth="2.5" d="M19 22q0-3 3-5" />
    </g>,
  ],
  focus: [
    '#AD99FF',
    '#5845C7',
    <>
      <circle
        cx="24"
        cy="25"
        r="14.5"
        fill="none"
        stroke="white"
        strokeWidth="3.5"
        strokeDasharray="75 20"
        transform="rotate(-47 24 25)"
      />
      <path fill="#DBCFFF" d="M24 14a11 11 0 0 1 10 15L24 25Z" />
      <path stroke="white" strokeWidth="3" d="M24 25l6-8" />
      <circle fill="#FFE08E" cx="24" cy="25" r="3" />
      <path d="M21 6h6" stroke="white" strokeWidth="3" />
    </>,
  ],
  letters: [
    '#FFB965',
    '#EF6745',
    <>
      <path fill="#FFDAA4" d="M9 20l13-10q2-1.8 4 0l13 10v13H9Z" />
      <rect x="14" y="13" width="20" height="20" rx="2" />
      <path stroke="#F29A58" strokeWidth="2" d="M19 18h10m-10 4h6" />
      <path fill="#FFF0D5" d="M9 20l15 9 15-9v13q0 4-4 4H13q-4 0-4-4Z" />
      <path d="M10 36l12-9q2-2 4 0l12 9q-1 1-4 1H14q-3 0-4-1" />
      <circle cx="24" cy="28" r="3.5" fill="#EF6745" />
    </>,
  ],
  wishlist: [
    '#5DD9B0',
    '#0F997B',
    <g transform="rotate(-8 24 24)">
      <rect x="12" y="10" width="24" height="29" rx="5" />
      <rect x="18" y="8" width="12" height="6" rx="3" fill="#BFF7CB" />
      <path
        stroke="#27AA86"
        strokeWidth="2.6"
        fill="none"
        d="M17 21l2 2 4-5m3 3h5M17 30l2 2 4-5m3 3h5"
      />
    </g>,
  ],
  daily: [
    '#FFCD5B',
    '#EF861D',
    <>
      <path fill="#FFE3A1" d="M23 33q1 5 11 5l5 2-1-6q5-9-5-12Z" />
      <path d="M10 36l1.5-7C3 19 11 9 22 9s17 9 13 17q-3 8-18 7Z" />
      <path fill="none" stroke="#F39B24" strokeWidth="3.2" d="M18 18c0-6 10-5 8 1-1 2-4 2-4 5" />
      <circle cx="22" cy="28" r="1.8" fill="#F39B24" />
    </>,
  ],
  pets: [
    '#FFAA8A',
    '#E85159',
    <>
      <path d="M10 24L11 12Q11 9 14 11L21 16Q24 15 27 16L34 11Q37 9 37 12L38 24C44 42 4 42 10 24" />
      <path fill="#FFB29B" d="M14 15l4 3-4 2zm20 0-4 3 4 2z" />
      <g fill="#693B46">
        <circle cx="17.5" cy="25" r="1.8" />
        <circle cx="30.5" cy="25" r="1.8" />
      </g>
      <path stroke="#E65D58" strokeWidth="2" fill="none" d="M20 29q2 3 4 0 2 3 4 0" />
    </>,
  ],
  achievements: [
    '#FFCA63',
    '#D9781D',
    <>
      <path fill="none" stroke="#FFEAAD" strokeWidth="3" d="M15 14H9q0 11 9 11m15-11h6q0 11-9 11" />
      <path d="M14 10h20v8q0 10-8 11v5h4q3 0 3 4H15q0-4 3-4h4v-5q-8-1-8-11Z" />
      <path fill="#F3A029" d="M24 13l2 4 4 1-3 3 .5 4-3.5-2-3.5 2 .5-4-3-3 4-1Z" />
    </>,
  ],
  cards: [
    '#79A2FF',
    '#4945C6',
    <>
      <rect
        x="10"
        y="12"
        width="22"
        height="26"
        rx="4"
        transform="rotate(-12 21 25)"
        fill="#B9D6FF"
      />
      <g transform="rotate(10 26 23)">
        <rect x="15" y="9" width="22" height="28" rx="4" />
        <rect x="18" y="12" width="16" height="18" rx="2" fill="#7982EC" />
        <circle cx="23" cy="17" r="2.4" fill="#FFE093" />
        <path d="M18 27l5-5 3 3 4-6 4 5v6H18Z" fill="#D3ECFF" />
      </g>
    </>,
  ],
  period: [
    '#FF99B4',
    '#D84178',
    <>
      <rect x="10" y="12" width="28" height="26" rx="6" />
      <path stroke="#FFCADC" strokeWidth="3.5" d="M17 10v5m14-5v5" />
      <path fill="#F2638C" d="M24 18c-2 3-6 7-6 10a6 6 0 0 0 12 0c0-3-4-7-6-10" />
      <path stroke="white" strokeWidth="1.8" d="M21 28q0 2 2 3" fill="none" />
    </>,
  ],
  import: [
    '#60DBE1',
    '#007DA8',
    <>
      <circle cx="20" cy="18" r="7" />
      <path d="M8 34c0-13 24-13 24 0q0 2-3 2H11q-3 0-3-2" />
      <circle cx="32" cy="30" r="10" fill="#076F94" />
      <path d="M32 24v11m-4-4 4 4 4-4" stroke="white" strokeWidth="2.8" fill="none" />
    </>,
  ],
} as const;

export type MiniAppId = keyof typeof artwork;

export function MiniAppArt({ id }: { id: MiniAppId }) {
  const gradient = useId();
  const [start, end, shape] = artwork[id];
  return (
    <svg
      className="miniapp-art"
      width="48"
      height="48"
      viewBox="0 0 48 48"
      fill="white"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2=".6" y2="1">
          <stop stopColor={start} />
          <stop offset="1" stopColor={end} />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="13" fill={`url(#${gradient})`} />
      {shape}
    </svg>
  );
}
