import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Phone drawer that rises from the bottom edge, on the native <dialog> like Dialog: focus trap, Esc,
 * inert page behind. Tapping the dimmed area above it or the handle closes it.
 */
export function MobileSheet({ open, title, onClose, children }: { open: boolean; title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      const opener = document.activeElement as HTMLElement | null;
      el.showModal();
      return () => opener?.focus();
    }
    if (!open && el.open) el.close();
    return undefined;
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A tap on the backdrop lands on the <dialog> itself, not on its content.
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="mobile-sheet modal-surface mx-0 mt-auto mb-0 max-h-[88dvh] w-full max-w-none overflow-hidden rounded-t-[22px] border border-b-0 border-white/8 bg-[#15121f] p-0 text-text shadow-[0_-18px_50px_rgb(0_0_0/0.55)] backdrop:bg-black/60"
    >
      {open && (
        <div className="flex max-h-[88dvh] flex-col">
          <button type="button" aria-label="Fechar" onClick={onClose} className="flex shrink-0 justify-center pt-2.5 pb-1">
            <span aria-hidden="true" className="h-1.5 w-11 rounded-full bg-white/20" />
          </button>
          <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-1 pb-3">
            <h2 id={titleId} className="text-[17px] font-bold">
              {title}
            </h2>
            <button
              type="button"
              aria-label="Fechar"
              onClick={onClose}
              className="-mr-1.5 rounded-full bg-white/6 p-2 text-muted transition-colors hover:bg-white/12 hover:text-text"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <div className="scrollbar-slim min-h-0 overflow-y-auto overscroll-contain px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))]">{children}</div>
        </div>
      )}
    </dialog>
  );
}
