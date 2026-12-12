// Reusable anchored popover for the composer's pickers: owns the open/close recipe (`.hidden`
// toggle, click-away, blur, visibilitychange) plus mutual exclusion — opening one closes any
// other. Positioning is pure CSS (`.tm-popover` inside `.tm-pop-wrap`, composer.css).

import { el } from '../dom';

export interface PopoverOptions {
  /** Element that toggles the popover on click (aria-expanded is kept in sync). */
  trigger: HTMLElement;
  /** Popover body — built by the caller; the primitive owns it once attached. */
  content: HTMLElement;
  /** Runs after the popover opens (reset the search field, rebuild the list, focus…). */
  onOpen?: () => void;
  /** Runs after the popover closes. */
  onClose?: () => void;
}

export interface PopoverHandle {
  /** Wrapper containing trigger + content — append this into the toolbar row. */
  el: HTMLElement;
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
}

// Every live popover — opening one closes the rest (one dropdown visible at a time).
const registry = new Set<PopoverHandle>();

export function createPopover(opts: PopoverOptions): PopoverHandle {
  const { trigger, content } = opts;
  content.classList.add('tm-popover');
  trigger.setAttribute('aria-haspopup', 'true');
  trigger.setAttribute('aria-expanded', 'false');

  const wrap = el('div', { class: 'tm-pop-wrap' }, trigger, content);
  let open = false;

  // Cap height to the space above the anchor (popovers only open upward from the
  // docked composer). Only shrinks below the CSS cap; clears on close.
  function fitPopover(): void {
    if (!open) return;
    content.style.maxHeight = '';
    const anchor = content.offsetParent as HTMLElement | null;
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : trigger.getBoundingClientRect().top;
    const cssCap = parseFloat(getComputedStyle(content).maxHeight);
    const spaceCap = Math.max(96, anchorTop - 16);
    const cap = Number.isFinite(cssCap) ? Math.min(cssCap, spaceCap) : spaceCap;
    content.style.maxHeight = `${Math.floor(cap)}px`;
  }

  const handle: PopoverHandle = {
    el: wrap,
    open() {
      if (open) return;
      registry.forEach((p) => p.close());
      open = true;
      content.classList.add('tm-open');
      trigger.setAttribute('aria-expanded', 'true');
      opts.onOpen?.();
      requestAnimationFrame(fitPopover);
    },
    close() {
      if (!open) return;
      open = false;
      content.classList.remove('tm-open');
      content.style.maxHeight = '';
      trigger.setAttribute('aria-expanded', 'false');
      opts.onClose?.();
    },
    toggle() {
      if (open) handle.close();
      else handle.open();
    },
    isOpen: () => open,
  };

  registry.add(handle);
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    handle.toggle();
  });
  document.addEventListener('click', (e) => {
    if (open && e.target instanceof Node && !wrap.contains(e.target)) handle.close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) handle.close();
  });
  // Popovers are transient — they never survive the view losing focus (e.g. tab switch).
  window.addEventListener('blur', () => handle.close());
  window.addEventListener('resize', fitPopover);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) handle.close();
  });
  return handle;
}
