<template>
  <slot />
</template>

<script setup lang="ts">
// The live turn of a chat transcript, as its own render boundary.
//
// Every streamed chunk and every tick of the 1 s elapsed counter changes what
// the live turn shows. Drawn here, those changes re-render this component
// alone, not ChatPanel and its composer. The markup stays in ChatPanel's slot,
// so it keeps ChatPanel's scoped styles and template refs; the slot runs inside
// this component's render, which is what tracks its reads.
defineSlots<{ default(): unknown }>()
</script>
