<template>
  <template v-for="(item, i) in items" :key="item.key">
    <slot :item="item" :i="i" />
  </template>
</template>

<script setup lang="ts" generic="T extends { key: string }">
import './chatActionMotion.css'
// The settled turns of a chat transcript, as their own render boundary.
//
// ChatPanel re-renders on every streamed chunk and on the live turn's 1 s
// elapsed counter. The turns above the live one depend on neither, so they are
// drawn here: this component re-renders only when the turn list or the state
// a turn's markup reads changes, never because its parent did. The markup
// itself stays in ChatPanel's slot, so it keeps ChatPanel's scoped styles; the
// slot runs inside this component's render, which is what tracks its reads.
defineProps<{ items: readonly T[] }>()
defineSlots<{ default(props: { item: T; i: number }): unknown }>()
</script>
