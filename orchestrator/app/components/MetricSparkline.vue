<script setup lang="ts">
// A sparkline of one or two metric series (docs/ui.md §5.15): a hand-written SVG stretched to its box, the lines in
// the tone's text color (currentColor), an area below the first series, gaps where values are missing. The image's
// accessible name carries the current value, since the line alone says nothing to a screen reader.
const props = withDefaults(
  defineProps<{
    series: MetricSeries[]
    /** the top of the scale; null scales to the largest value of all series */
    max?: number | null
    label: string
    /** `sm` on the node canvas's tiles, `lg` on the node page's charts */
    size?: 'sm' | 'lg'
  }>(),
  { max: null, size: 'sm' },
)

const shapes = computed(() => {
  const max = props.max ?? sparklineMax(props.series.map((series) => series.values))
  return props.series.map((series) => ({ tone: series.tone, area: series.area, shape: sparklineShape(series.values, max) }))
})
</script>

<template>
  <svg
    :viewBox="`0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`"
    preserveAspectRatio="none"
    role="img"
    :aria-label="label"
    class="block w-full overflow-visible"
    :class="size === 'lg' ? 'h-16' : 'h-7'"
  >
    <g v-for="(item, index) in shapes" :key="index" :class="STATUS_TEXT_CLASS[item.tone]">
      <template v-if="item.area">
        <polygon v-for="(points, segment) in item.shape.areas" :key="`a${segment}`" :points="points" fill="currentColor" fill-opacity="0.12" stroke="none" />
      </template>
      <polyline
        v-for="(points, segment) in item.shape.lines"
        :key="`l${segment}`"
        :points="points"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linejoin="round"
        stroke-linecap="round"
        vector-effect="non-scaling-stroke"
      />
    </g>
  </svg>
</template>
