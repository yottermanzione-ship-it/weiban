import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  HandTap,
  Plant,
  UsersThree,
  CaretRight,
  Gear,
  Hand,
  PawPrint,
  Plus,
  TennisBall,
  Fish,
  Moon,
} from './old-icons.js';
import {
  PET_LIMITS,
  PetEndpoints,
  type Pet,
  type PetDetail,
  type PetSpecies,
} from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { useUpdates } from '../data/updates.js';
import { useCharacterNames } from '../data/character-names.js';
import { prepareImage, uploadMedia } from '../data/upload.js';
import { CharacterAvatar } from './character-avatar.js';
import { MediaImg } from './media.js';
import { CachedPicture } from './avatar-cache.js';
import { AlertDialog, showToast } from './toast.js';
import { NavBar, Sheet, useEscape } from './shell-kit.js';
import guideCat from './pet-companion-media/cat-calico-idle.webp';
import guideDog from './pet-companion-media/dog-shiba-idle.webp';
import guideRabbit from './pet-companion-media/rabbit-gray-idle.webp';
import { CompanionArt, resolveCompanionLook } from './pet-companion-art.js';
import { PetFindBall } from './pet-find-ball.js';

/*
 * 共同领养宠物（PLAY-02；设计 pet.md）。只奖励不惩罚：没有饥饿值、没有「今天还没喂」、没有上限提示。
 * 按钮互动不调用模型，动作由宠物动画呈现。
 */

const stageNames: Record<string, string> = { baby: '幼年', junior: '少年', adult: '成年' };
type PetAction = NonNullable<ComponentProps<typeof CompanionArt>['action']>;

const careActions = {
  feed: 'eat',
  play: 'play',
  pat: 'pat',
} as const satisfies Record<string, PetAction>;
type PetInteraction = keyof typeof careActions;

function usePetsChanged(refresh: () => void) {
  useUpdates((update) => {
    if (update.type === 'data.changed' && (update.data as { section?: string })?.section === 'pets')
      refresh();
  });
}

function useNames(ids: string[]) {
  const { state } = useChat();
  const names = useCharacterNames(ids);
  return (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || 'TA';
}

function useActiveContactIds() {
  const { state } = useChat();
  return useMemo(
    () => new Set(state.contacts.filter((c) => c.status === 'active').map((c) => c.characterId)),
    [state.contacts],
  );
}

function PetImage({ image, alt, size }: { image: Pet['image']; alt: string; size?: number }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || !frame.current) return;
    // Check the grant when the image approaches the viewport, not when an offscreen row mounts.
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '320px' },
    );
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [visible]);
  return (
    <span
      ref={frame}
      className="pet-image"
      style={size ? { width: size, height: size } : undefined}
    >
      {visible && (
        <CachedPicture
          key={image.mediaId}
          mediaId={image.mediaId}
          hintUrl={image.url}
          alt={alt}
          fallback={<span className="pet-image-fallback">{alt}</span>}
        />
      )}
    </span>
  );
}

function PetArt(props: ComponentProps<typeof CompanionArt>) {
  return resolveCompanionLook(props.image) ? (
    <CompanionArt {...props} />
  ) : (
    <PetImage image={props.image} alt={props.alt} size={props.size} />
  );
}

/** 聊天信息页「和 TA 的相处 › 我们的宠物」。 */
export function PetRow({ characterId }: { characterId: string }) {
  const pets = useRemote(PetEndpoints.listPets, { query: { characterId } });
  usePetsChanged(pets.refresh);
  const pet = pets.data?.items.find((p) => p.status === 'active');
  return (
    <Link
      className="row-link"
      to={pet ? `/pets/${pet.petId}` : `/pets/adopt?characterId=${characterId}`}
    >
      <span>我们的宠物</span>
      <small>{pet ? pet.name : '一起领养'} ›</small>
    </Link>
  );
}

function SendAwayConfirmDialog({
  pet,
  who,
  pending,
  onCancel,
  onConfirm,
}: {
  pet: Pick<Pet, 'name'>;
  who: string;
  pending: boolean;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <AlertDialog
      title={`送养 ${pet.name}？`}
      message={
        <p className="hint">
          送养后会腾出 1 个在养名额，{pet.name}
          会移到「回忆」里，成长记录和相册都会保留，但不能再接回来。之后可以和 {who}{' '}
          或其他好友领养新宠物。
        </p>
      }
      confirmLabel="确认送养"
      pending={pending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

/** 满额时直接挑选一只在养宠物送养：先选宠物，再进不可逆二次确认，只调送养接口，绝不删除历史数据。 */
function SendAwayPickerFlow({
  open,
  activePets,
  nameOf,
  activeContacts,
  onClose,
  onSentAway,
}: {
  open: boolean;
  activePets: Pet[];
  nameOf(characterId: string): string;
  activeContacts: Set<string>;
  onClose(): void;
  onSentAway(pet: Pet): void;
}) {
  const [selected, setSelected] = useState<Pet | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) {
      setSelected(null);
      setError('');
    }
  }, [open]);
  if (!open) return null;
  if (selected) {
    const pet = selected;
    return (
      <SendAwayConfirmDialog
        pet={pet}
        who={nameOf(pet.characterId)}
        pending={pending}
        onCancel={() => {
          if (!pending) setSelected(null);
        }}
        onConfirm={() => {
          if (pending) return;
          setPending(true);
          setError('');
          void api
            .call(PetEndpoints.sendAway, { params: { petId: pet.petId } })
            .then(() => {
              setSelected(null);
              onSentAway(pet);
              onClose();
            })
            .catch((e) => {
              const message = friendlyError(e);
              setError(message);
              setSelected(null);
              showToast(message, 2500, 'error');
            })
            .finally(() => setPending(false));
        }}
      />
    );
  }
  return (
    <Sheet title="选择要送养的宠物" closeLabel="取消" closeDisabled={pending} onClose={onClose}>
      <div className="pet-send-away-sheet">
        <p className="pet-send-away-note">
          同时最多在养 {PET_LIMITS.activeTotal}{' '}
          只宠物。送养其中一只会立即腾出名额，成长记录和相册都会保留在「回忆」里，但送养后无法接回。
        </p>
        {error && (
          <p role="alert" className="notice-bar">
            {error}
          </p>
        )}
        <div className="panel rows pet-send-away-list">
          {activePets.map((pet) => {
            const deleted = !activeContacts.has(pet.characterId);
            return (
              <button
                key={pet.petId}
                type="button"
                className="pet-send-away-row"
                onClick={() => {
                  setError('');
                  setSelected(pet);
                }}
              >
                <PetArt image={pet.image} alt={pet.name} size={48} />
                <span className="pet-list-info">
                  <span className="pet-list-name">
                    <strong>{pet.name}</strong>
                    <span className="tag">{stageNames[pet.stage] ?? ''}</span>
                  </span>
                  <small className="hint">
                    <span className="pet-list-owner">
                      <span>
                        和 {nameOf(pet.characterId)}
                        {deleted ? '（已删除）' : ''}
                      </span>
                      <span>第 {pet.daysAdopted} 天</span>
                    </span>
                  </small>
                </span>
                <span className="pet-send-away-action">送养</span>
              </button>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}

// ---------- 宠物总览（服务 › 宠物） ----------

export function PetsPage() {
  const pets = useRemote(PetEndpoints.listPets, { query: {} });
  usePetsChanged(pets.refresh);
  const [sendAwayOpen, setSendAwayOpen] = useState(false);
  const items = pets.data?.items ?? [];
  const active = items.filter((p) => p.status === 'active');
  const memories = items.filter((p) => p.status === 'sent_away');
  const name = useNames(items.map((p) => p.characterId));
  const contacts = useActiveContactIds();
  const full = active.length >= PET_LIMITS.activeTotal;
  const navigate = useNavigate();
  if (pets.data && items.length === 0 && !flag(GUIDE_SEEN))
    return (
      <PetGuide
        onStart={() => {
          setFlag(GUIDE_SEEN);
          navigate('/pets/adopt');
        }}
      />
    );
  const row = (pet: Pet, memory: boolean) => {
    const deleted = !memory && !contacts.has(pet.characterId);
    return (
      <Link key={pet.petId} to={`/pets/${pet.petId}`} className={memory || deleted ? 'muted' : ''}>
        <PetArt image={pet.image} alt={pet.name} size={56} />
        <span className="pet-list-info">
          <span className="pet-list-name">
            <strong>{pet.name}</strong>
            {!memory && <span className="tag">{stageNames[pet.stage] ?? ''}</span>}
          </span>
          <small className="hint">
            {deleted ? (
              `${name(pet.characterId)} 已删除，恢复 TA 时${pet.name}会回来`
            ) : (
              <span className="pet-list-owner">
                <span>和 {name(pet.characterId)}</span>
                <span>
                  {memory ? '养了' : '第'} {pet.daysAdopted} 天
                </span>
              </span>
            )}
          </small>
        </span>
        <CaretRight />
      </Link>
    );
  };
  return (
    <main className="pet-list">
      <NavBar title="宠物" fallback="/miniapps" />
      {pets.loading && !pets.data && (
        <p className="page-note" role="status">
          正在读取宠物…
        </p>
      )}
      {pets.error && !pets.data && (
        <div className="empty">
          <p role="alert">{pets.error}</p>
          <button className="text-button" onClick={pets.refresh}>
            重试
          </button>
        </div>
      )}
      {pets.data && active.length === 0 && memories.length === 0 ? (
        <>
          <div className="empty">
            <PawPrint size={48} aria-hidden />
            <p>和 TA 一起养一只小家伙吧</p>
          </div>
          <div className="action-footer">
            <Link className="button primary" to="/pets/adopt">
              开始领养
            </Link>
          </div>
        </>
      ) : (
        pets.data && (
          <>
            <p className="section-label">
              在养 {active.length} 只（最多 {PET_LIMITS.activeTotal} 只）
            </p>
            <div className="panel rows">{active.map((p) => row(p, false))}</div>
            {full ? (
              <section className="pet-full-card" aria-label="在养名额已满">
                <p className="pet-full-title">已养满 {PET_LIMITS.activeTotal} 只宠物</p>
                <p className="hint">
                  想腾出位置领养新宠物，可以先送养其中一只。送养后会移入「回忆」，成长记录和相册都会保留，但无法接回。
                </p>
                <button type="button" className="tonal full" onClick={() => setSendAwayOpen(true)}>
                  选择一只送养腾位置
                </button>
              </section>
            ) : (
              <Link className="plain full" to="/pets/adopt">
                ＋ 和 TA 一起领养
              </Link>
            )}
            {memories.length > 0 && (
              <>
                <h2 className="section-label">回忆</h2>
                <div className="panel rows">{memories.map((p) => row(p, true))}</div>
              </>
            )}
          </>
        )
      )}
      <SendAwayPickerFlow
        open={sendAwayOpen}
        activePets={active}
        nameOf={name}
        activeContacts={contacts}
        onClose={() => setSendAwayOpen(false)}
        onSentAway={(pet) => {
          pets.refresh();
          showToast(`已送养「${pet.name}」，已腾出 1 个在养名额`, 2500, 'success');
        }}
      />
    </main>
  );
}

// ---------- 首次引导（docs/refactor/02 第 6.3 节） ----------

const GUIDE_SEEN = 'weiban:pet-guide-seen';
function flag(key: string) {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
function setFlag(key: string) {
  try {
    localStorage.setItem(key, '1');
  } catch {
    // 无法记住时下次再显示
  }
}

function PetGuide({ onStart }: { onStart(): void }) {
  const { state } = useChat();
  const hasContacts = state.contacts.some((c) => c.status === 'active' && c.conversationId);
  return (
    <main>
      <NavBar title="宠物" fallback="/miniapps" />
      <section className="pet-guide adoption-guide" aria-label="宠物是什么">
        <div className="pet-guide-art" aria-hidden>
          {[guideCat, guideDog, guideRabbit].map((src) => (
            <img key={src} src={src} alt="" />
          ))}
        </div>
        <h2>和 TA 一起养一只小家伙</h2>
        <div className="guide-lines">
          <p className="guide-line">
            <UsersThree size={24} aria-hidden />
            <span>
              <strong>你们俩一起养</strong>
              <small>TA 会在聊天里提起它、发它的照片</small>
            </span>
          </p>
          <p className="guide-line">
            <HandTap size={24} aria-hidden />
            <span>
              <strong>点一点就能互动</strong>
              <small>喂食、玩耍、摸摸，不花积分</small>
            </span>
          </p>
          <p className="guide-line">
            <Plant size={24} aria-hidden />
            <span>
              <strong>它只会长大，不会生病挨饿</strong>
              <small>不用每天打卡，想起来就来看看</small>
            </span>
          </p>
        </div>
        <div className="action-footer">
          {hasContacts ? (
            <button className="primary" onClick={onStart}>
              开始领养
            </button>
          ) : (
            <Link className="button primary" to="/contacts/add">
              先去添加一个 TA
            </Link>
          )}
          <p className="hint center action-note">
            <span className="phrase">每位好友可合养 1 只，</span>
            <span className="phrase">最多 {PET_LIMITS.activeTotal} 只</span>
          </p>
        </div>
      </section>
    </main>
  );
}

/** 从聊天里按 TA 打开：已有宠物 → 宠物主页；没有 → 领养页（TA 已选好）。 */
export function PetWithPage() {
  const { characterId = '' } = useParams();
  const navigate = useNavigate();
  const pets = useRemote(PetEndpoints.listPets, { query: { characterId }, networkOnly: true });
  useEffect(() => {
    if (!pets.data) return;
    const pet = pets.data.items.find((p) => p.status === 'active');
    navigate(pet ? `/pets/${pet.petId}` : `/pets/adopt?characterId=${characterId}`, {
      replace: true,
    });
  }, [pets.data, characterId, navigate]);
  return (
    <main>
      <NavBar title="宠物" fallback="/services/pets" />
      {pets.error ? (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={pets.refresh}>重试</button>
        </div>
      ) : (
        <p className="page-note" role="status">
          正在读取宠物…
        </p>
      )}
    </main>
  );
}

// ---------- 领养（一页完成，第 6.4 节） ----------

export function AdoptPage() {
  const [guided, setGuided] = useState(() => flag(GUIDE_SEEN));
  if (!guided)
    return (
      <PetGuide
        onStart={() => {
          setFlag(GUIDE_SEEN);
          setGuided(true);
        }}
      />
    );
  return <AdoptForm />;
}

function AdoptForm() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { state } = useChat();
  const pets = useRemote(PetEndpoints.listPets, { query: {} });
  const species = useRemote(PetEndpoints.listSpecies);
  const activeContacts = useActiveContactIds();
  const [sendAwayOpen, setSendAwayOpen] = useState(false);
  const activePets = (pets.data?.items ?? []).filter((p) => p.status === 'active');
  const taken = new Set(activePets.map((p) => p.characterId));
  const candidates = state.contacts.filter(
    (c) => c.status === 'active' && c.conversationId && !taken.has(c.characterId),
  );
  const name = useNames(state.contacts.map((c) => c.characterId));
  const preset = params.get('characterId');
  const [chosen, setChosen] = useState<string | null>(preset);
  const characterId = chosen && candidates.some((c) => c.characterId === chosen) ? chosen : null;
  const [pick, setPick] = useState<{ speciesId: string; appearanceId: string } | null>(null);
  const [petName, setPetName] = useState('');
  const [naming, setNaming] = useState<{
    requestId: string;
    names: string[];
    status: string;
  } | null>(null);
  const [namingNote, setNamingNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const requestKey = useRef(crypto.randomUUID());
  const chosenSpecies: PetSpecies | undefined = species.data?.items.find(
    (s) => s.speciesId === pick?.speciesId,
  );
  const appearance = chosenSpecies?.appearances.find((a) => a.appearanceId === pick?.appearanceId);
  const full = activePets.length >= PET_LIMITS.activeTotal;

  // 起名请求：轮询直到候选名回来（也随 data.changed(pets) 刷新）。
  const [namingRevision, setNamingRevision] = useState(0);
  usePetsChanged(() => {
    pets.refresh();
    setNamingRevision((v) => v + 1);
  });
  useEffect(() => {
    if (!naming || naming.status !== 'pending') return;
    let active = true;
    const timer = window.setTimeout(() => {
      void api
        .call(PetEndpoints.getNamingRequest, {
          params: { requestId: naming.requestId },
          networkOnly: true,
        })
        .then((r) => {
          if (!active) return;
          setNaming({ requestId: r.requestId, names: r.names, status: r.status });
          if (r.status === 'failed') setNamingNote('TA 暂时没想出来，你可以先自己起一个');
          else if (r.status === 'ready') setNamingNote('');
        })
        .catch(() => {});
    }, 1500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [naming, namingRevision]);

  async function askName() {
    if (!characterId || !pick) return;
    setNamingNote(`${name(characterId)} 正在想名字…`);
    try {
      const r = await api.call(PetEndpoints.requestNames, {
        body: { characterId, speciesId: pick.speciesId, appearanceId: pick.appearanceId },
      });
      setNaming({ requestId: r.requestId, names: r.names, status: r.status });
      if (r.status === 'ready') setNamingNote('');
    } catch (e) {
      setNamingNote(
        e instanceof ApiFailure && e.code === 'insufficient_balance'
          ? `积分不足，${name(characterId)} 暂时没法起名，你可以先自己起一个`
          : friendlyError(e),
      );
    }
  }
  const nameLength = Array.from(petName.trim()).length;
  const missing = full
    ? `已养满 ${PET_LIMITS.activeTotal} 只，先送养一只腾出名额`
    : !characterId
      ? '先选和谁一起养'
      : !pick
        ? '先选一只'
        : nameLength === 0
          ? '先起个名字'
          : nameLength > PET_LIMITS.nameMaxChars
            ? `名字最多 ${PET_LIMITS.nameMaxChars} 个字`
            : null;
  async function adopt() {
    if (missing || !characterId || !pick) return;
    setPending(true);
    setError('');
    try {
      const pet = await api.call(PetEndpoints.adopt, {
        body: {
          clientRequestId: requestKey.current,
          characterId,
          speciesId: pick.speciesId,
          appearanceId: pick.appearanceId,
          name: petName.trim(),
          namingRequestId: naming?.requestId ?? null,
        },
      });
      navigate(`/pets/${pet.petId}?new=1`, { replace: true });
    } catch (e) {
      setError(
        e instanceof ApiFailure && e.code === 'limit_reached'
          ? `每个 TA 只能一起养 1 只，最多同时养 ${PET_LIMITS.activeTotal} 只`
          : friendlyError(e),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <main className="adopt-page">
      <NavBar title="一起领养" fallback="/services/pets" />
      <div className="adopt-preview" aria-live="polite">
        {appearance ? (
          <PetArt image={appearance.images.baby} alt={appearance.name} size={96} />
        ) : (
          <span className="adopt-placeholder">选一只吧</span>
        )}
        <div>
          <strong>{petName.trim() || '还没起名'}</strong>
          {characterId ? (
            <small className="hint pet-with">
              <CharacterAvatar id={characterId} size={20} /> 和 {name(characterId)} 一起养
            </small>
          ) : (
            <small className="hint">还没选和谁一起养</small>
          )}
        </div>
      </div>

      <h2 className="adopt-step">① 和谁一起养</h2>
      {pets.loading && !pets.data ? (
        <div className="skeleton-row" role="status" />
      ) : full ? (
        <div className="pet-full-card" role="status">
          <p className="pet-full-title">
            已养满 {PET_LIMITS.activeTotal} 只在养宠物，暂时无法继续领养
          </p>
          <p className="hint">
            送养其中一只即可腾出名额，成长记录和相册会保留在「回忆」里，但送养后无法接回。
          </p>
          <div className="pet-full-actions">
            <button type="button" className="tonal" onClick={() => setSendAwayOpen(true)}>
              去选一只送养
            </button>
            <Link className="text-button" to="/services/pets">
              查看我的宠物
            </Link>
          </div>
        </div>
      ) : candidates.length === 0 ? (
        <p className="hint">
          {state.contacts.some((c) => c.status === 'active')
            ? `每个 TA 只能一起养 1 只，最多同时养 ${PET_LIMITS.activeTotal} 只 · `
            : '还没有角色 · '}
          {state.contacts.some((c) => c.status === 'active') ? (
            <Link to="/services/pets">去看看我的宠物</Link>
          ) : (
            <Link to="/plaza">去角色广场</Link>
          )}
        </p>
      ) : (
        <div className="adopt-who" role="radiogroup" aria-label="和谁一起养">
          {candidates.map((c) => (
            <button
              key={c.characterId}
              type="button"
              role="radio"
              aria-checked={characterId === c.characterId}
              onClick={() => setChosen(c.characterId)}
            >
              <CharacterAvatar id={c.characterId} size={48} />
              {name(c.characterId)}
            </button>
          ))}
        </div>
      )}

      <h2 className="adopt-step">② 选一只</h2>
      {species.loading && !species.data && <div className="skeleton-row" role="status" />}
      {species.error && !species.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={species.refresh}>重试</button>
        </div>
      )}
      {species.data?.items.length === 0 && (
        <div className="empty">
          <p>小家伙们正在赶来，稍后再试试</p>
          <button onClick={species.refresh}>重试</button>
        </div>
      )}
      <div className="adopt-pets" role="radiogroup" aria-label="选一只">
        {species.data?.items.flatMap((s) =>
          s.appearances.map((a) => (
            <button
              key={a.appearanceId}
              type="button"
              role="radio"
              aria-label={a.name}
              aria-checked={pick?.appearanceId === a.appearanceId}
              onClick={() => setPick({ speciesId: s.speciesId, appearanceId: a.appearanceId })}
            >
              <PetArt image={a.images.baby} alt={a.name} />
              {a.name}
            </button>
          )),
        )}
      </div>
      {appearance && (
        <div className="stage-strip">
          长大后：
          {(['baby', 'junior', 'adult'] as const).map((stage) => (
            <span key={stage} className="stage-thumb">
              <PetArt image={appearance.images[stage]} alt={stageNames[stage]!} size={48} />
              <small>{stageNames[stage]}</small>
            </span>
          ))}
        </div>
      )}
      <h2 className="adopt-step">③ 起个名字</h2>
      <div className="stack">
        <label>
          给它起个名字
          <input
            value={petName}
            maxLength={16}
            onChange={(e) => setPetName(e.target.value)}
            aria-invalid={nameLength > PET_LIMITS.nameMaxChars}
          />
        </label>
        <small className={nameLength > PET_LIMITS.nameMaxChars ? 'error' : 'hint'}>
          {nameLength}/{PET_LIMITS.nameMaxChars}
        </small>
        {characterId && pick && (
          <button
            className="tonal"
            disabled={naming?.status === 'pending'}
            onClick={() => void askName()}
          >
            让 {name(characterId)} 起名
          </button>
        )}
        {namingNote && <small className="hint">{namingNote}</small>}
        {naming?.status === 'ready' && (
          <div className="chip-row">
            {naming.names.map((n) => (
              <button
                key={n}
                className="chip"
                aria-selected={petName === n}
                onClick={() => setPetName(n)}
              >
                {n}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="action-footer">
        <button className="primary" disabled={pending || !!missing} onClick={() => void adopt()}>
          {missing ?? `和 ${name(characterId!)} 一起领养「${petName.trim()}」`}
        </button>
      </div>
      <SendAwayPickerFlow
        open={sendAwayOpen}
        activePets={activePets}
        nameOf={name}
        activeContacts={activeContacts}
        onClose={() => setSendAwayOpen(false)}
        onSentAway={(pet) => {
          pets.refresh();
          showToast(`已送养「${pet.name}」，现在可以继续领养`, 2500, 'success');
        }}
      />
    </main>
  );
}

// ---------- 宠物主页 ----------

type View = 'home' | 'timeline' | 'album' | 'settings' | 'rename';
type PetCue = { action: PetAction; duration?: number; next?: PetCue };
type PetMotion = PetCue & { key: number };

const idleCue: PetCue = { action: 'idle' };
const wakingCue: PetCue = { action: 'stretch' };
const restingCue: PetCue = { action: 'sleep', duration: 6_000, next: wakingCue };
const ambientCues = [wakingCue, { action: 'groom' }, restingCue] satisfies PetCue[];

function usePetRoom(active: boolean, ambient: boolean, welcome: boolean) {
  const stageFrame = useRef<HTMLDivElement>(null);
  const ambientIndex = useRef(0);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [visible, setVisible] = useState(() => !document.hidden);
  const [motion, setMotion] = useState<PetMotion>(() => ({
    action: welcome ? 'celebrate' : 'idle',
    key: 0,
  }));

  useEffect(() => {
    if (!active || !stageFrame.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setInView(!!entry?.isIntersecting));
    observer.observe(stageFrame.current);
    return () => observer.disconnect();
  }, [active]);

  useEffect(() => {
    if (!active) return;
    function visibilityChanged() {
      setVisible(!document.hidden);
      if (document.hidden) setMotion((previous) => ({ ...idleCue, key: previous.key + 1 }));
    }
    visibilityChanged();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => document.removeEventListener('visibilitychange', visibilityChanged);
  }, [active]);

  useEffect(() => {
    if (!active || !inView || !visible || document.hidden) return;
    const idle = motion.action === 'idle';
    if (idle && !ambient) return;
    const timer = window.setTimeout(
      () => {
        if (document.hidden) return;
        const next = idle
          ? ambientCues[ambientIndex.current++ % ambientCues.length]!
          : (motion.next ?? idleCue);
        setMotion((current) => (current === motion ? { ...next, key: motion.key + 1 } : current));
      },
      idle ? 9_000 : (motion.duration ?? 2_050),
    );
    return () => window.clearTimeout(timer);
  }, [active, ambient, inView, visible, motion]);

  function perform(cue: PetCue) {
    setMotion((previous) => ({ ...cue, key: previous.key + 1 }));
  }

  return { stageFrame, motion, perform };
}

export function PetPage() {
  const { petId = '' } = useParams();
  return <PetDetailPage key={petId} petId={petId} />;
}

function PetDetailPage({ petId }: { petId: string }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const remote = useRemote(PetEndpoints.getPet, { params: { petId }, networkOnly: true });
  usePetsChanged(remote.refresh);
  const [pet, setPet] = useState<PetDetail | null>(null);
  const [view, setView] = useState<View>('home');
  const [error, setError] = useState('');
  const [confirmSendAway, setConfirmSendAway] = useState(false);
  const [sendingAway, setSendingAway] = useState(false);
  const [newName, setNewName] = useState('');
  const [pop, setPop] = useState(params.get('new') === '1');
  const contacts = useActiveContactIds();
  const { state } = useChat();
  useEffect(() => {
    if (remote.data) setPet(remote.data);
  }, [remote.data]);
  const name = useNames(pet ? [pet.characterId] : []);
  const memory = pet?.status === 'sent_away';
  const deleted = !!pet && !memory && !contacts.has(pet.characterId);
  const readOnly = memory || deleted;
  const builtIn = !!pet && !!resolveCompanionLook(pet.image);
  const heading = useId();
  const { stageFrame, motion, perform } = usePetRoom(
    !!pet && !readOnly && view === 'home',
    builtIn,
    pop,
  );
  if (!pet)
    return (
      <main>
        <NavBar title="宠物" fallback="/services/pets" />
        {remote.error ? (
          <div className="empty">
            <p>{remote.error}</p>
            <button onClick={remote.refresh}>重试</button>
          </div>
        ) : (
          <p className="page-note" role="status">
            正在读取宠物…
          </p>
        )}
      </main>
    );
  const who = name(pet.characterId);
  const conversationId = state.contacts.find(
    (c) => c.characterId === pet.characterId,
  )?.conversationId;

  async function interact(kind: PetInteraction) {
    perform({ action: careActions[kind] });
    setError('');
    try {
      const r = await api.call(PetEndpoints.interact, {
        params: { petId },
        body: { kind, clientActionId: crypto.randomUUID() },
      });
      setPet((p) => (p ? { ...p, ...r.pet } : p));
    } catch (e) {
      setError(friendlyError(e));
    }
  }

  function tapPet() {
    if (motion.action === 'sleep') {
      perform(wakingCue);
    } else if (motion.action === 'hello') {
      perform({ action: 'listen' });
    } else {
      perform({ action: 'hello' });
    }
  }

  function toggleRest() {
    perform(motion.action === 'sleep' ? wakingCue : restingCue);
  }

  async function update(body: { name?: string; allowMomentsShare?: boolean }) {
    setError('');
    try {
      setPet(await api.call(PetEndpoints.updatePet, { params: { petId }, body }));
      return true;
    } catch (e) {
      setError(friendlyError(e));
      return false;
    }
  }

  const header = (title: string, onBack: () => void, right?: ReactNode) => (
    <NavBar title={title} onBack={onBack} right={right} />
  );

  if (view === 'timeline')
    return (
      <main>
        {header('成长记录', () => setView('home'))}
        <ol className="timeline">
          {pet.timeline.map((entry, i) => (
            <li key={i} className="timeline-item">
              <span className="timeline-dot" aria-hidden />
              <div className="timeline-content">
                <small className="timeline-time">
                  {new Date(entry.at).toLocaleDateString('zh-CN', {
                    month: 'long',
                    day: 'numeric',
                  })}
                </small>
                <p>{timelineText(entry, who)}</p>
              </div>
            </li>
          ))}
        </ol>
      </main>
    );
  if (view === 'album')
    return <PetAlbum pet={pet} who={who} readOnly={readOnly} onBack={() => setView('home')} />;
  if (view === 'rename' && !readOnly)
    return (
      <main>
        {header(
          '改名字',
          () => setView('settings'),
          <button
            className="text-button"
            disabled={
              !newName.trim() || Array.from(newName.trim()).length > PET_LIMITS.nameMaxChars
            }
            onClick={() =>
              void update({ name: newName.trim() }).then((ok) => {
                if (ok) setView('settings');
              })
            }
          >
            完成
          </button>,
        )}
        <label>
          名字
          <input
            autoFocus
            value={newName}
            maxLength={16}
            onChange={(e) => setNewName(e.target.value)}
          />
        </label>
        <small
          className={Array.from(newName.trim()).length > PET_LIMITS.nameMaxChars ? 'error' : 'hint'}
        >
          {Array.from(newName.trim()).length}/{PET_LIMITS.nameMaxChars}
        </small>
        {error && <p role="alert">{error}</p>}
      </main>
    );
  if (view === 'settings' && !readOnly)
    return (
      <main>
        {header('设置', () => setView('home'))}
        <div className="panel rows">
          <label className="switch-row">
            <span>
              允许 {who} 在朋友圈晒{pet.name}
              <small className="hint"> TA 只会晒{pet.name}，不会提到你</small>
            </span>
            <input
              type="checkbox"
              checked={pet.allowMomentsShare}
              onChange={(e) => void update({ allowMomentsShare: e.target.checked })}
            />
          </label>
          <button
            className="row-button"
            onClick={() => {
              setNewName(pet.name);
              setView('rename');
            }}
          >
            改名字
            <small>{pet.name} ›</small>
          </button>
        </div>
        <button className="danger danger-row" onClick={() => setConfirmSendAway(true)}>
          送养
        </button>
        {error && <p role="alert">{error}</p>}
        {confirmSendAway && (
          <SendAwayConfirmDialog
            pet={pet}
            who={who}
            pending={sendingAway}
            onCancel={() => {
              if (!sendingAway) setConfirmSendAway(false);
            }}
            onConfirm={() => {
              if (sendingAway) return;
              setSendingAway(true);
              setError('');
              void api
                .call(PetEndpoints.sendAway, { params: { petId } })
                .then(() => {
                  setConfirmSendAway(false);
                  navigate('/services/pets', { replace: true });
                })
                .catch((e) => {
                  setConfirmSendAway(false);
                  setError(friendlyError(e));
                })
                .finally(() => setSendingAway(false));
            }}
          />
        )}
      </main>
    );

  const stages = ['baby', 'junior', 'adult'] as const;
  const stageIndex = Math.max(0, stages.indexOf(pet.stage as (typeof stages)[number]));
  return (
    <main className="pet-page">
      {header(
        pet.name,
        () => navigate(-1),
        readOnly ? (
          <span className="tag neutral">{memory ? '回忆' : '只读'}</span>
        ) : (
          <button className="icon-button" aria-label="宠物设置" onClick={() => setView('settings')}>
            <Gear size={22} />
          </button>
        ),
      )}
      <section className="pet-room" aria-labelledby={heading}>
        <div
          ref={stageFrame}
          className={`pet-stage ${builtIn && !readOnly ? 'companion-room-stage' : ''} ${pop ? 'card-pop' : ''}`}
          data-action={!readOnly ? motion.action : undefined}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setPop(false);
          }}
        >
          <h2 id={heading} className="pet-room-title">
            宠物
          </h2>
          <span className="tag stage-tag">{stageNames[pet.stage] ?? ''}</span>
          {readOnly ? (
            <span className="pet-portrait">
              <PetArt image={pet.image} alt={pet.name} />
            </span>
          ) : (
            <>
              <button
                type="button"
                className="pet-portrait"
                aria-label={`叫${pet.name}`}
                data-reaction={!builtIn && motion.action !== 'idle' ? motion.action : undefined}
                data-replay={!builtIn ? motion.key % 2 : undefined}
                onClick={tapPet}
              >
                <PetArt image={pet.image} alt="" action={motion.action} replay={motion.key} />
              </button>
              <button
                type="button"
                className="pet-rest"
                aria-label={`小窝，${motion.action === 'sleep' ? '叫醒' : '让它休息'}`}
                onClick={toggleRest}
              >
                <Moon size={17} aria-hidden />
                小窝
              </button>
            </>
          )}
        </div>
        {!readOnly && (
          <>
            <div className="pet-actions">
              {(
                [
                  ['feed', '喂食', Fish],
                  ['play', '玩耍', TennisBall],
                  ['pat', '摸摸', Hand],
                ] as const
              ).map(([kind, label, Icon]) => (
                <button key={kind} className="pet-action" onClick={() => void interact(kind)}>
                  <span className="pet-action-icon">
                    <Icon size={28} aria-hidden />
                  </span>
                  <small>{label}</small>
                </button>
              ))}
            </div>
            <PetFindBall
              onCue={(action) => {
                if (action === 'catch') {
                  perform({ action, duration: 900, next: { action: 'celebrate' } });
                } else {
                  perform({ action });
                }
              }}
            />
          </>
        )}
      </section>
      <section className="pet-growth" aria-label="成长记录摘要">
        <div className="pet-with">
          <Link to={`/characters/${pet.characterId}`} aria-label="查看资料">
            <CharacterAvatar id={pet.characterId} size={42} />
          </Link>
          <div className="pet-companion">
            <h2 className="play-name">{who}</h2>
            <p className="hint">
              {deleted ? (
                <>好友已删除，恢复后{pet.name}会回来</>
              ) : (
                <>
                  共同领养<span className="phrase">第 {pet.daysAdopted} 天</span>
                </>
              )}
            </p>
          </div>
          <p className="pet-intimacy">
            亲密值 <strong className="numeric">{pet.intimacy}</strong>
          </p>
        </div>
        <ol className="growth-steps" aria-label="成长阶段">
          {stages.map((stage, i) => (
            <li
              key={stage}
              className={i <= stageIndex ? 'done' : ''}
              aria-current={i === stageIndex ? 'step' : undefined}
            >
              <span aria-hidden />
              <small>{stageNames[stage]}</small>
              <small className="hint phrase">
                第 {stage === 'baby' ? 1 : PET_LIMITS.stageStartDay[stage]} 天
              </small>
            </li>
          ))}
        </ol>
      </section>
      <div className="panel rows">
        <button className="row-button" onClick={() => setView('timeline')}>
          成长记录 <small>›</small>
        </button>
        <button className="row-button" onClick={() => setView('album')}>
          相册 <small>›</small>
        </button>
      </div>
      {!readOnly && conversationId && (
        <Link className="plain full" to={`/chat/${conversationId}`}>
          去和 {who} 聊聊{pet.name}
        </Link>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

function timelineText(entry: PetDetail['timeline'][number], who: string) {
  const d = entry.detail;
  switch (entry.kind) {
    case 'adopted':
      return `和 ${d.characterName ?? who} 一起领养了${d.name ?? ''}${d.namedBy === 'character' ? `，名字是 ${d.characterName ?? who} 起的` : ''}`;
    case 'stage_changed':
      return `${d.name ?? ''}长成${stageNames[d.stage ?? ''] ?? ''}啦`;
    case 'renamed':
      return `${d.from ?? ''} 改名为 ${d.to ?? ''}`;
    case 'sent_away':
      return `${d.name ?? ''}被送养了`;
    default:
      return '';
  }
}

function PetAlbum({
  pet,
  who,
  readOnly,
  onBack,
}: {
  pet: PetDetail;
  who: string;
  readOnly: boolean;
  onBack(): void;
}) {
  const album = useRemote(PetEndpoints.listAlbum, {
    params: { petId: pet.petId },
    networkOnly: true,
  });
  const [uploading, setUploading] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  useEscape(() => setViewing(null));
  const input = useRef<HTMLInputElement>(null);
  const photos = [...(album.data?.items ?? [])].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploading(true);
    try {
      const prepared = await prepareImage(file);
      const media = await uploadMedia('pet_photo', prepared.blob);
      await api.call(PetEndpoints.addAlbumPhoto, {
        params: { petId: pet.petId },
        body: { mediaId: media.mediaId },
      });
      album.refresh();
    } catch (e) {
      showToast(friendlyError(e));
    } finally {
      setUploading(false);
    }
  }
  return (
    <main>
      <NavBar
        title="相册"
        onBack={onBack}
        right={
          !readOnly && (
            <button
              className="icon-button"
              aria-label="上传照片"
              disabled={uploading}
              onClick={() => input.current?.click()}
            >
              <Plus size={22} />
            </button>
          )
        }
      />
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => void pick(e)} />
      {uploading && <span className="spinner" role="status" aria-label="正在上传" />}
      {album.loading && !album.data && (
        <p className="page-note" role="status">
          正在读取相册…
        </p>
      )}
      {album.error && (
        <div className="empty">
          <p role="alert">{album.error}</p>
          <button className="text-button" disabled={album.loading} onClick={album.refresh}>
            {album.loading ? '正在重试…' : '重试'}
          </button>
        </div>
      )}
      {album.data && photos.length === 0 && (
        <p className="empty">
          {who} 发来的{pet.name}照片会收在这里
        </p>
      )}
      <div className="album-grid">
        {photos.map((photo, index) => (
          <button
            key={photo.photoId}
            className="album-cell"
            aria-label={`查看第 ${index + 1} 张照片`}
            onClick={() => setViewing(photo.mediaId)}
          >
            <MediaImg mediaId={photo.mediaId} />
            {photo.source === 'character' && (
              <span className="album-source">
                <CharacterAvatar id={pet.characterId} size={16} />
              </span>
            )}
          </button>
        ))}
      </div>
      {viewing && (
        <div
          className="ios-save-scrim"
          role="dialog"
          aria-label="查看照片"
          onClick={() => setViewing(null)}
        >
          <MediaImg mediaId={viewing} thumbnail={false} />
        </div>
      )}
    </main>
  );
}
