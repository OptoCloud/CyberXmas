<script lang="ts" module>
  export type DoorShape = 'single' | 'wide' | 'grand';
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';

  // The door opening: the door opens and light floods the page. A regular door swings on its
  // hinge, a double-width door lifts like a flap and the large door parts as a pair. A locked door
  // rattles and stays shut. A click or any key skips it. Skipped entirely for reduced-motion preferences.
  const { day, shape = 'single', denied = false, note = '' }: { day: number | null; shape?: DoorShape; denied?: boolean; note?: string } = $props();
  const frames = ['--pine', '--cinnabar', '--gold-text', '--post-blue'];
  let duration = $derived(denied ? 1300 : 1600);
  let frame = $derived(frames[((day ?? 1) + 3) % frames.length]!);
  let digits = $derived(String(day ?? ''));
  let half = $derived(Math.ceil(digits.length / 2));

  let overlay: HTMLDivElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: ((completed: boolean) => void) | undefined;
  let release: (() => void) | undefined;

  /** Skip on any click or key press, and swallow that click so it does not open another door. */
  function listenForSkip() {
    const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
    const skip = (event: Event) => {
      if (event instanceof KeyboardEvent && ['Shift', 'Control', 'Alt', 'Meta', 'Tab'].includes(event.key)) return;
      event.preventDefault();
      if (event.type === 'pointerdown') {
        addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => removeEventListener('click', swallow, { capture: true }), 600);
      }
      stop(true);
    };
    addEventListener('pointerdown', skip, { capture: true });
    addEventListener('keydown', skip, { capture: true });
    release = () => {
      removeEventListener('pointerdown', skip, { capture: true });
      removeEventListener('keydown', skip, { capture: true });
    };
  }

  export function stop(completed = false) {
    clearTimeout(timer);
    release?.();
    release = undefined;
    if (overlay?.matches(':popover-open')) overlay.hidePopover();
    finish?.(completed);
    finish = undefined;
  }

  export function play(): Promise<boolean> {
    stop();
    if (!overlay?.showPopover || matchMedia('(prefers-reduced-motion: reduce)').matches) return Promise.resolve(true);
    overlay.showPopover();
    listenForSkip();
    return new Promise<boolean>((resolve) => {
      finish = resolve;
      timer = setTimeout(() => stop(true), duration);
    });
  }

  onDestroy(() => stop());
</script>

<div class="opening" class:denied popover="manual" inert aria-hidden="true"
  style={`--opening-duration:${duration}ms;--frame:var(${frame})`} bind:this={overlay}>
  {#if day !== null}
    <div class="opening-stage" data-shape={shape}>
      <div class="opening-light"></div>
      {#if shape === 'grand'}
        <div class="opening-leaf left"><b>{digits.slice(0, half)}</b><i></i></div>
        <div class="opening-leaf right"><b>{digits.slice(half)}</b><i></i></div>
      {:else}
        <div class="opening-leaf"><small>December</small><b>{day}</b><i></i></div>
      {/if}
    </div>
  {/if}
  <p class="opening-caption">{note}</p>
  <p class="opening-skip">Tap, click or press any key to skip</p>
</div>
