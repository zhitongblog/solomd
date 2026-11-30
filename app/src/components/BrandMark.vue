<script setup lang="ts">
withDefaults(defineProps<{
  size?: number;
  label?: string;
}>(), {
  size: 24,
  label: '',
});
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 1024 1024"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect width="1024" height="1024" rx="206" fill="#14122b" />
    <path
      d="M356 772V512V252H596L712 382L596 512H356"
      fill="none"
      stroke="#8b7bff"
      stroke-width="56"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <g fill="#f4f2ff">
      <circle cx="356" cy="772" r="64" />
      <circle cx="356" cy="512" r="64" />
      <circle cx="356" cy="252" r="64" />
      <circle cx="596" cy="252" r="64" />
      <circle cx="596" cy="512" r="64" />
    </g>
    <circle cx="712" cy="382" r="76" fill="#ffd166" />
  </svg>
</template>
