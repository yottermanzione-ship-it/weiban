import { CachedPicture } from './avatar-cache.js';
import { CharacterAvatar } from './character-avatar.js';
import { OldIcon } from './old-icons.js';

/** 群头像：最多 4 个成员头像拼成宫格；没有成员时橙底白色群组图标（3.12）。 */
export function GroupAvatar({
  ids,
  mediaId,
  size = 48,
}: {
  ids: string[];
  mediaId?: string | null;
  size?: number;
}) {
  if (mediaId)
    return (
      <span
        className="group-avatar custom-group-avatar"
        style={{ width: size, height: size }}
        role="img"
        aria-label="群头像"
      >
        <CachedPicture
          key={mediaId}
          mediaId={mediaId}
          width={size}
          height={size}
          fallback={<OldIcon name="wechat/chat_pair" size={Math.round(size * 0.52)} />}
        />
      </span>
    );
  const cell = Math.floor((size - 4) / 2);
  return (
    <span
      className={`group-avatar ${ids.length === 0 ? 'empty' : ''}`}
      style={{ width: size, height: size, gridTemplateColumns: `repeat(2, ${cell}px)` }}
      aria-hidden
    >
      {ids.length === 0 ? (
        <OldIcon name="wechat/chat_pair" size={Math.round(size * 0.52)} />
      ) : (
        ids.slice(0, 4).map((id) => <CharacterAvatar key={id} id={id} size={cell} radius={2} />)
      )}
    </span>
  );
}
