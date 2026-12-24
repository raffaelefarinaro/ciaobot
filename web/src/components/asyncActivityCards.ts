import { defineAsyncComponent, h } from 'vue'
import { subagentTitle } from '../lib/subagentCard'

// Share one download between live and saved turns. Keep the task visible offline.
export const SubagentCard = defineAsyncComponent({
  loader: () => import('./SubagentCard.vue'),
  errorComponent: {
    inheritAttrs: false,
    props: ['card'],
    setup: props => () => h('span', subagentTitle(props.card)),
  },
})

export const ScheduleCard = defineAsyncComponent({
  loader: () => import('./ScheduleCard.vue'),
  errorComponent: {
    inheritAttrs: false,
    props: ['card'],
    setup: props => () => h('span', props.card.title || props.card.id),
  },
})
