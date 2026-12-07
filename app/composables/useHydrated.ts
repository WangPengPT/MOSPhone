/**
 * False only during the first hydration render, true afterwards (and on later client navigations).
 * Portal data loads client-only (`server: false`), so loading UI must stay hidden until hydration
 * finishes or the client markup will not match the server HTML.
 */
export function useHydrated() {
  const nuxtApp = useNuxtApp()
  const hydrated = ref(import.meta.client && !nuxtApp.isHydrating)
  if (import.meta.client && !hydrated.value) {
    onMounted(() => {
      hydrated.value = true
    })
  }
  return hydrated
}
