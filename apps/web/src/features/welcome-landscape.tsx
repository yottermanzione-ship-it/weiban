/** 欢迎页的湖面与小船，颜色跟随应用主题。 */
export function WelcomeLandscape() {
  return (
    <div className="welcome-landscape" aria-hidden="true">
      <svg preserveAspectRatio="none" viewBox="0 0 390 448" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="welcomeGlow" x2="0" y2="1">
            <stop stopColor="var(--paper)" />
            <stop offset=".55" stopColor="var(--dusk)" />
            <stop offset="1" stopColor="var(--silt)" />
          </linearGradient>
          <linearGradient id="lakeTint" x1="0" x2="0" y2="1">
            <stop stopColor="var(--wave)" />
            <stop offset=".72" stopColor="var(--grass)" />
            <stop offset="1" stopColor="var(--shim)" />
          </linearGradient>
        </defs>
        <rect width="390" height="448" fill="url(#welcomeGlow)" />
        <circle cx="253" cy="182" r="43" fill="var(--sun)" />
        <g fill="var(--mutedCloud)" opacity=".63">
          <path d="m179 173 129-12q24-18 38-6 2-10 24-12 7-24 26-12v32Z" />
          <path d="m-30 170 75-10q20-26 41-10 18-7 28 7l39 5Z" />
        </g>
        <path
          d="M0 145q61 11 129 58 32 18 57 18 16-5 39-14c34-13 64-10 91 1l74-34v132H0"
          fill="var(--air)"
        />
        <path d="M0 198q23-9 49 2l53-21 71 41 104 6q41-11 71-37l42-17v125H0" fill="var(--ridge)" />
        <path d="M-4 175q49 12 104 51l99 27q47-4 94-23 57-21 100-44v169H-4" fill="var(--sea)" />
        <path d="m0 204 29 14 35 1q57 26 169 40l44-8 34-17 39-7 40-20v92H0Z" fill="var(--pines)" />
        <path d="M0 250q97-11 202 10l188-13v201H0Z" fill="url(#lakeTint)" />
        <path
          d="M0 273l203-8-87 15 210-3 64 15-71 6-96-9-158 10 28-10-93 4"
          fill="var(--foam)"
          opacity=".65"
        />
        <path
          d="m0 240 62 8 42 13-83 13-21-3zm390-18-82 26-42 11 67 6-31 9 88 9Z"
          fill="var(--deep)"
        />
        <path
          d="M0 207h4l5 13 6 6H9l8 12h-6l8 9H0Zm41 43 8-20 6 20m306-9 4-16 7-13 4 10 8 13 2-44 5 6v42"
          fill="var(--deep)"
        />
        <path
          d="m302 324 82-18m-316-8 134 2m71-33 21-2m-29 3 7 3h45m-110 40h41m-122 10 22 1"
          stroke="var(--foam)"
          strokeWidth="1.65"
          opacity=".57"
          strokeLinecap="round"
        />
        <path d="m165 291 38-1 7-4-4 8-36 2Z" fill="var(--deep)" />
        <path d="m179 289 14-33v33Z" fill="#fffdf6" />
        <path d="m196 267v21h11" fill="#fa9356" />
        <path d="M96 199v-10h14v10m251 11v-9h12v9" fill="#fff6d7" />
        <path d="m92 189 11-7 11 7m244 12 9-6 9 6" fill="#ea885e" />
        <path
          d="M150 149q8-3 14 3 5-8 16-8M176 132q4-1 10 3 5-6 12-5M192 155q4-1 9 2 3-4 9-4"
          fill="none"
          stroke="var(--pines)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}
