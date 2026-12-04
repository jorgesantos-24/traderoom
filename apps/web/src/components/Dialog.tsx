import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Modal built on the native <dialog>: focus trap, Esc to close and inert background
 * come from the browser. Focus returns to whatever opened it.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
  wide = false,
  xl = false,
  flush = false,
  closeButton = false,
}: {
  open: boolean;
  title: string;
  onClose(): void;
  children: ReactNode;
  wide?: boolean;
  /** Widest modal (two-column layouts such as the deposit). */
  xl?: boolean;
  /** No padding or gap in the body: the content lays itself out edge to edge. */
  flush?: boolean;
  /** An X next to the title that closes the modal. */
  closeButton?: boolean;
}) {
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
      className={`modal-surface m-auto ${xl ? 'w-[min(900px,calc(100vw-2rem))]' : wide ? 'w-[min(760px,calc(100vw-2rem))]' : 'w-[min(440px,calc(100vw-2rem))]'} max-h-[calc(100dvh-88px)] overflow-hidden rounded-[16px] border border-white/8 bg-[#15121f] p-0 text-text shadow-[0_24px_60px_rgb(0_0_0/0.5)] backdrop:bg-black/60`}
    >
      {open && (
        <div className="flex max-h-[inherit] flex-col">
          <div className="flex min-h-[57px] shrink-0 items-center justify-between gap-3 border-b border-white/8 px-[18px] py-[14px]">
            <h2 id={titleId} className="text-[15px] font-semibold text-[#d2d0d7]">
              {title}
            </h2>
            {closeButton && (
              <button
                type="button"
                aria-label="Fechar"
                onClick={onClose}
                className="-mr-1.5 rounded-full p-1.5 text-muted transition-colors hover:bg-white/10 hover:text-text"
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            )}
          </div>
          {flush ? (
            <div className="flex min-h-0 flex-col overflow-y-auto">{children}</div>
          ) : (
            <div className="scrollbar-slim flex min-h-0 flex-col gap-4 overflow-y-auto px-[18px] pt-4 pb-5 *:shrink-0">{children}</div>
          )}
        </div>
      )}
    </dialog>
  );
}
