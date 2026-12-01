<script lang="ts">
  import { onDestroy } from 'svelte';
  import Seal from './Seal.svelte';

  // The door opening: the seal peels off, the door swings out and light floods the page. A locked
  // door rattles and stays shut. A click or any key skips it. Skipped entirely for reduced-motion
  // preferences.
  const { day, denied = false, note = '' }: { day: number | null; denied?: boolean; note?: string } = $props();
  const frames = ['--pine', '--cinnabar', '--gold-text', '--post-blue'];
  let duration = $derived(denied ? 1500 : 2200);
  let frame = $derived(frames[((day ?? 1) + 3) % frames.length]!);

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
    <div class="opening-stage">
      <div class="opening-light"></div>
      <div class="opening-leaf"><small>December</small><b>{day}</b><i></i></div>
      <div class="opening-seal"><Seal {day} stage /></div>
    </div>
  {/if}
  <p class="opening-caption">{note}</p>
  <p class="opening-skip">Tap, click or press any key to skip</p>
</div>
