import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Dialog } from './toast.js';

// Only the permission flow, home screen tutorial and popup announcements share this slot.
// Claim synchronously so two effects in the same commit cannot both open.
const PromptContext = createContext<{
  owner: symbol | null;
  claim(id: symbol): boolean;
  release(id: symbol): void;
  isFree(): boolean;
} | null>(null);

export function InitialPrompts({ children }: { children: ReactNode }) {
  const [owner, setOwner] = useState<symbol | null>(null);
  const [slot] = useState(() => {
    let current: symbol | null = null;
    return {
      claim(id: symbol) {
        if (current) return current === id;
        current = id;
        setOwner(id);
        return true;
      },
      release(id: symbol) {
        if (current !== id) return;
        current = null;
        setOwner(null);
      },
      isFree: () => current === null,
    };
  });
  return <PromptContext.Provider value={{ owner, ...slot }}>{children}</PromptContext.Provider>;
}

const availableOutsideShell = () => true;

export function useInitialPrompt() {
  const context = useContext(PromptContext);
  const claim = context?.claim;
  const release = context?.release;
  const [id] = useState(() => Symbol());
  const claimSlot = useCallback(() => claim?.(id) ?? true, [claim, id]);
  const releaseSlot = useCallback(() => release?.(id), [release, id]);
  useEffect(() => releaseSlot, [releaseSlot]);
  return {
    claim: claimSlot,
    release: releaseSlot,
    isFree: context?.isFree ?? availableOutsideShell,
    available: !context?.owner,
    ownsSlot: !context || context.owner === id,
  };
}

export function AnnouncementDialog(props: ComponentProps<typeof Dialog>) {
  const { claim, available, ownsSlot } = useInitialPrompt();
  useEffect(() => {
    if (available) claim();
  }, [available, claim]);
  return ownsSlot ? <Dialog {...props} manageFocus /> : null;
}
