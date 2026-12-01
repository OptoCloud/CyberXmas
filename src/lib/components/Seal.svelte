<script lang="ts">
  // Today's seal: a holographic tamper-evident sticker.
  const { day }: { day: number } = $props();
  let label = $derived(day === 25 ? '✦' : String(day).padStart(2, '0'));
</script>

<span class="seal" aria-hidden="true">
  <span class="seal-holo"><b>Sealed</b><span>{day === 25 ? label : `#${label}`}</span><small>Tamper evident</small></span>
</span>
