/** 小程序的圆形标识共用 48 单位画布，小图以轮廓和留白区分。 */
const artwork = {
  reminders: [
    'var(--mini-blue, #2782E8)',
    <>
      <path d="M21.5 13a2.5 2.5 0 0 1 5 0c5 1.1 7 5.2 7 10.5 0 2.6.9 4.1 2.3 6 1.2 1.6.5 3-1.3 3h-21c-1.8 0-2.5-1.4-1.3-3 1.4-1.9 2.3-3.4 2.3-6 0-5.3 2-9.4 7-10.5" />
      <path d="M20.5 34.5h7a3.7 3.7 0 0 1-7 0" />
    </>,
  ],
  focus: [
    '#12B373',
    <>
      <circle cx="24" cy="24" r="14.5" fill="#09B873" />
      <path d="M24 9.5a14.5 14.5 0 0 1 12.56 21.75L24 24Z" fill="#87E8B5" />
      <path d="M24 14v10l7.3 4.2" fill="none" stroke="white" strokeWidth="3" />
    </>,
  ],
  letters: [
    'var(--mini-blue, #2987F4)',
    <>
      <path d="M8.4 22.2 37 11.8q1.6-.6 1.3 1l-5.4 23q-.4 1.6-1.9.6L21 29l-4.5 4q-.9.8-1.1-.4l-1.4-7L8.4 24q-2-.7 0-1.8Z" />
      <path fill="#B4D9FF" d="M14 25.6 32.3 16 19 27.6 15.6 33Z" />
      <path fill="#1660AB" d="m15.6 33 3.4-5.4 2 1.4Z" />
    </>,
  ],
  wishlist: [
    '#07C160',
    <>
      <path d="M24 36.3C18 32.3 10 26.2 10 19.2A7.7 7.7 0 0 1 24 15a7.7 7.7 0 0 1 14 4.2c0 7-8 13.1-14 17.1Z" />
      <path stroke="white" strokeWidth="3" fill="none" d="m18.5 23 3.7 3.8 7.3-7.2" />
    </>,
  ],
  daily: [
    '#F5A623',
    <>
      <path d="M24 11c8.8 0 15 5.3 15 12.4S32.8 36 24 36a20 20 0 0 1-6.3-1l-5 2q-1.2.4-.7-.9l1.6-4.3C4.4 24 10.1 11 24 11Z" />
      <g fill="white">
        <circle cx="19" cy="23" r="2.2" />
        <circle cx="29" cy="23" r="2.2" />
      </g>
    </>,
  ],
  pets: [
    '#FFB026',
    <>
      <path
        fill="var(--mini-cat, #34312D)"
        d="M10 26c0-4 0-15 2-15 1 0 5 2 7.8 4a22 22 0 0 1 8.4 0c2.8-2 6.8-4 7.8-4 2 0 2 11 2 15 0 7-5.3 10.8-14 10.8S10 33 10 26Z"
      />
      <g fill="var(--mini-cat-eye,#FFF0CD)">
        <ellipse cx="18.5" cy="25" rx="1.6" ry="2.4" />
        <ellipse cx="29.5" cy="25" rx="1.6" ry="2.4" />
      </g>
      <path fill="var(--mini-nose,#F9AB7B)" d="M22 28q2-.6 4 0l-2 2Z" />
    </>,
  ],
  achievements: [
    '#FFAC22',
    <>
      <path fill="#F48325" d="M13 35l5-13h12l5 13-7-1-4 5-4-5Z" />
      <circle cx="24" cy="21" r="12.5" fill="#FFB623" />
      <path fill="#fff" d="m24 13 2.6 5.3 5.8.9-4.2 4 .9 5.8-5.1-2.7-5.1 2.7.9-5.8-4.2-4 5.8-.9Z" />
    </>,
  ],
  cards: [
    '#527CE2',
    <>
      <rect
        x="10.5"
        y="12"
        width="20"
        height="24"
        rx="3.5"
        transform="rotate(-13 20 24)"
        fill="#AACFF7"
      />
      <g transform="rotate(10 27 24)">
        <rect x="17" y="11" width="20" height="26" rx="3.5" />
        <path fill="white" d="M20 30l4.6-5 2.8 2.8 3.7-5.8 3 5.1V31H20Z" />
        <circle cx="24" cy="18.7" r="2.25" fill="white" />
      </g>
    </>,
  ],
  period: [
    '#F56584',
    <g fill="#EE617B">
      {[0, 72, 144, 216, 288].map((a) => (
        <ellipse key={a} cx="24" cy="16" rx="5.9" ry="7.9" transform={`rotate(${a} 24 24)`} />
      ))}
      <circle cx="24" cy="24" r="3.8" fill="#FFF2F5" />
    </g>,
  ],
  import: [
    '#1BB09F',
    <>
      <g fill="#00AB99">
        <circle cx="19" cy="18" r="6.5" />
        <path d="M8 33c.7-10.2 22.3-10.2 23 0q0 2-2 2H10q-2 0-2-2Z" />
      </g>
      <path d="M39 20H30.5m4-4-4 4 4 4" fill="none" stroke="#00AB99" strokeWidth="2.8" />
    </>,
  ],
} as const;

export type MiniAppId = keyof typeof artwork;

export function MiniAppArt({ id }: { id: MiniAppId }) {
  const [color, mark] = artwork[id];

  return (
    <svg
      className="miniapp-art"
      width="48"
      height="48"
      viewBox="0 0 48 48"
      fill={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="24" cy="24" r="24" fill={color} fillOpacity={0.11} />
      {mark}
    </svg>
  );
}
