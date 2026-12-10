import { useEffect, useRef } from 'react';
import { create } from 'zustand';

/**
 * Which pending native input requests are answerable on screen right now in their history card.
 *
 * One question has one home: its card in the history. The composer's answer panel (`NativeQuestions`) is the fallback for
 * when that card is not visible (scrolled away, not mounted yet, or folded in Conversation), so it steps aside for exactly
 * the requests listed here.
 */
interface QuestionPresence {
  shown: ReadonlySet<string>;
  set: (id: string, visible: boolean) => void;
}

export const useQuestionPresence = create<QuestionPresence>((setState, get) => ({
  shown: new Set<string>(),
  set: (id, visible) => {
    const current = get().shown;
    if (current.has(id) === visible) return;
    const next = new Set(current);
    if (visible) next.add(id); else next.delete(id);
    setState({ shown: next });
  },
}));

/**
 * Rendered inside an interactive question card: reports whether that card is on screen for `requestId`. It draws nothing
 * (a hidden span) and observes its parent, so the card's layout is untouched.
 */
export function QuestionShown({ requestId }: { requestId: string }) {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const card = marker.current?.parentElement;
    const set = useQuestionPresence.getState().set;
    if (!card) return;
    if (typeof IntersectionObserver === 'undefined') {
      set(requestId, true);
      return () => set(requestId, false);
    }
    const observer = new IntersectionObserver(([entry]) => set(requestId, !!entry && entry.isIntersecting && entry.intersectionRatio >= 0.25), { threshold: [0, 0.25, 1] });
    observer.observe(card);
    return () => { observer.disconnect(); set(requestId, false); };
  }, [requestId]);
  return <span ref={marker} hidden />;
}
