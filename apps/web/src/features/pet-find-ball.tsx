import { useId, useState } from 'react';
import { Flower, Gift, Plant, TennisBall } from './old-icons.js';

const hidingSpots = [
  { name: '花垫', icon: Flower },
  { name: '玩具箱', icon: Gift },
  { name: '花盆', icon: Plant },
] as const;

interface Round {
  ball: number;
  tried: number[];
  found: boolean;
  message: string;
}

export function PetFindBall({
  petName,
  onCue,
}: {
  petName: string;
  onCue(action: 'peek' | 'listen' | 'catch'): void;
}) {
  const heading = useId();
  const [round, setRound] = useState<Round | null>(null);

  function startRound() {
    const ball = round
      ? (round.ball + 1 + Math.floor(Math.random() * (hidingSpots.length - 1))) % hidingSpots.length
      : Math.floor(Math.random() * hidingSpots.length);
    setRound({
      ball,
      tried: [],
      found: false,
      message: `${petName}把球藏好了。看看藏在哪儿？`,
    });
    onCue('peek');
  }

  function look(index: number) {
    if (!round || round.found || round.tried.includes(index)) return;
    const found = index === round.ball;
    const nearby = Math.abs(index - round.ball) === 1;
    const spot = hidingSpots[index]!;
    const message = found
      ? `${spot.name}那里找到球啦！${petName}叼着球跑回来了。`
      : nearby
        ? `${spot.name}那里是空的。${petName}在旁边嗅了嗅，球就在隔壁。`
        : `${spot.name}那里是空的。${petName}跑向了另一头。`;
    setRound({ ...round, tried: [...round.tried, index], found, message });
    onCue(found ? 'catch' : nearby ? 'peek' : 'listen');
  }

  return (
    <section className="pet-find-ball" aria-labelledby={heading}>
      <div className="pet-find-heading">
        <span className="pet-find-symbol" aria-hidden="true">
          <TennisBall size={22} />
        </span>
        <h2 id={heading}>找找小球</h2>
        <button
          type="button"
          className="tonal pet-find-start"
          aria-disabled={!!round && !round.found}
          onClick={() => {
            if (!round || round.found) startRound();
          }}
        >
          {!round ? '一起找球' : round.found ? '再藏一次' : '找球中'}
        </button>
      </div>
      {round && (
        <div className="pet-find-board">
          {hidingSpots.map(({ icon: Icon, name }, index) => {
            const tried = round.tried.includes(index);
            const found = round.found && index === round.ball;
            return (
              <button
                key={name}
                type="button"
                className="pet-find-spot"
                data-state={found ? 'found' : tried ? 'empty' : undefined}
                aria-disabled={tried || round.found}
                onClick={() => look(index)}
              >
                <span aria-hidden="true">
                  {found ? <TennisBall size={26} /> : <Icon size={26} />}
                </span>
                {name}
                {found ? ' · 找到了' : tried ? ' · 空的' : ''}
              </button>
            );
          })}
        </div>
      )}
      {round && (
        <p role="status" className="pet-find-hint">
          {round.message}
        </p>
      )}
    </section>
  );
}
