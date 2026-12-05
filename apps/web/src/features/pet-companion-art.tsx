import { useState, type CSSProperties } from 'react';
import type { Pet } from '@weiban/contracts';
import { CachedPicture } from './avatar-cache.js';
import './pet-companion-art.css';

const coats = [
  ['cat-orange', 'cat-tux', 'cat-calico'],
  ['dog-shiba', 'dog-white', 'dog-panda'],
  ['rabbit-snow', 'rabbit-gray', 'rabbit-tea'],
] as const;
const stages = ['baby', 'junior', 'adult'] as const;
const poses = [
  'idle',
  'hello',
  'pat',
  'eat',
  'play',
  'sleep',
  'stretch',
  'peek',
  'listen',
  'groom',
  'catch',
  'celebrate',
] as const;
export type CompanionAction = (typeof poses)[number];

// These are the immutable media IDs seeded by 0084. Uploaded replacement art has its own ID.
export function resolveCompanionLook(image: Pet['image']) {
  const match = /^5e7a0000-0000-4000-8000-000000000([123])([123])([123])$/.exec(image.mediaId);
  if (!match) return null;
  return {
    coat: coats[Number(match[1]) - 1]![Number(match[2]) - 1]!,
    stage: stages[Number(match[3]) - 1]!,
  };
}

const assets = import.meta.glob<string>('./pet-companion-media/*.webp', {
  eager: true,
  import: 'default',
  query: '?url&no-inline',
});

export function CompanionArt({
  image,
  alt,
  size,
  action,
  replay = 0,
}: {
  image: Pet['image'];
  alt: string;
  size?: number;
  action?: CompanionAction;
  replay?: number;
}) {
  const look = resolveCompanionLook(image);
  const base = `./pet-companion-media/${look?.coat}`;
  const portrait = assets[`${base}-idle.webp`];
  const sheet = assets[`${base}-poses.webp`];
  const [unavailable, setUnavailable] = useState<readonly string[]>([]);
  const pose = action ?? 'idle';
  const index = poses.indexOf(pose);
  const animated = action !== undefined && !!sheet && !unavailable.includes(sheet);
  const source = animated ? sheet : portrait;
  const style: CSSProperties | undefined =
    size === undefined ? undefined : { width: size, height: size };
  return (
    <span className="pet-image companion-art" style={style} data-stage={look?.stage}>
      {look && source && !unavailable.includes(source) ? (
        <span className="companion-body">
          <span className="companion-drawing" key={`${pose}:${replay}`} data-pose={action}>
            <img
              className={animated ? 'companion-atlas' : 'companion-still'}
              src={source}
              alt={alt}
              loading={animated ? 'eager' : 'lazy'}
              decoding="async"
              onError={() =>
                setUnavailable((failed) => (failed.includes(source) ? failed : [...failed, source]))
              }
              style={
                animated
                  ? { left: `${-(index % 4) * 100}%`, top: `${-Math.floor(index / 4) * 100}%` }
                  : undefined
              }
            />
          </span>
        </span>
      ) : (
        <CachedPicture
          mediaId={image.mediaId}
          hintUrl={image.url}
          alt={alt}
          fallback={<span>{alt}</span>}
        />
      )}
    </span>
  );
}
