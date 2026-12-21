import type { Meta, StoryObj } from '@storybook/vue3-vite'
import ArtifactSkeleton from '../components/ArtifactSkeleton.vue'

const meta = { title: 'Artifacts/Loading', component: ArtifactSkeleton } satisfies Meta<typeof ArtifactSkeleton>
export default meta
type Story = StoryObj<typeof meta>
export const Grid: Story = {}
export const List: Story = { args: { list: true } }
export const Archived: Story = { args: { archived: true } }
export const Detail: Story = { args: { detail: true } }
export const History: Story = { args: { history: true } }
