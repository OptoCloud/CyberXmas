<script lang="ts">
  // Today's seal. Both forms are rendered and the theme's stylesheet shows one: a holographic
  // tamper-evident sticker on the print theme, a smartcard chip on the CRT theme.
  const { day }: { day: number } = $props();
  let label = $derived(day === 25 ? '✦' : String(day).padStart(2, '0'));
</script>

<span class="seal" aria-hidden="true">
  <span class="seal-print">
    <span class="seal-holo"><b>Sealed</b><span>{day === 25 ? label : `#${label}`}</span><small>Tamper evident</small></span>
  </span>
  <span class="seal-crt">
    <svg class="seal-chip" viewBox="0 0 60 48" overflow="visible">
      <rect class="chip-body" x="1" y="1" width="58" height="46" rx="8" />
      <path class="chip-shine" d="M9 1h22L1 31V9a8 8 0 0 1 8-8z" />
      <path class="chip-lines" d="M1 16h18M1 32h18M41 16h18M41 32h18M19 1v14M19 33v14M41 1v14M41 33v14" />
      <rect class="chip-lines" x="19" y="15" width="22" height="18" rx="3" />
    </svg>
    <span class="chip-label">AUTH {label}</span>
  </span>
</span>
