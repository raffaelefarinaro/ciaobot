<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
import LoginSkeleton from './LoginSkeleton.vue'

const LoginView = defineAsyncComponent({
  loader: () => import('./LoginView.vue'),
  loadingComponent: LoginSkeleton,
  delay: 0,
})
</script>

<template>
  <LoginView />
</template>
