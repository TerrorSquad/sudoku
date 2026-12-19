<script setup lang="ts">
defineProps<{
  formattedTime: string;
  isPaused: boolean;
  mistakes: number;
  /** 0 = unlimited. */
  maxMistakes: number;
  showTimer: boolean;
  /** Personal best to pace against, formatted; empty hides it. */
  bestTime: string;
  /** The clock has run past `bestTime`. */
  pastBest: boolean;
  /** `bestTime` is a friend's time from a challenge code, not the player's own best. */
  challenge?: boolean;
  showMistakes: boolean;
  /** Hints used; 0 shows nothing. */
  hints: number;
  /** Cells filled in and to fill in all; null hides the progress line. */
  progress: { done: number; total: number } | null;
  /** Right digits in a quick row; 0 hides the badge. */
  combo: number;
  difficulty: string;
}>();

defineEmits<{
  (e: "toggle-pause"): void;
  (e: "exit-game"): void;
  (e: "turn"): void;
}>();

// The Hint button's bulb.
const BULB =
  "M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z";
</script>

<template>
  <div
    data-tour="pause"
    class="panel relative flex items-center justify-between gap-2 px-3.5 py-2.5 sm:gap-3"
  >
    <div class="flex items-center gap-3">
      <!-- Exit button-->
      <button
        @click="$emit('exit-game')"
        :aria-label="$t('game.exitToMenu')"
        class="flex items-center gap-1.5 text-xs font-semibold text-zinc-600 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
      >
        <AppIcon
          class="h-5 w-5"
          path="M11 15l-3-3m0 0l3-3m-3 3h8M3 12a9 9 0 1118 0 9 9 0 01-18 0z"
        />
      </button>

      <!-- Difficulty label-->
      <span
        class="rounded-full border border-violet-500/25 bg-violet-500/10 px-2.5 py-0.5 text-[0.6875rem] font-bold text-violet-700 dark:text-violet-300"
      >
        {{ difficulty }}
      </span>
      <!-- Phones have no room for the count: there the line along the bottom tells it. -->
      <span
        v-if="progress"
        aria-hidden="true"
        class="hidden text-xs whitespace-nowrap text-zinc-600 tabular-nums sm:inline dark:text-zinc-400"
      >
        {{ $t("game.left", { n: progress.total - progress.done }) }}
      </span>
    </div>

    <!-- Timer -->
    <div class="flex shrink-0 items-center gap-2">
      <!-- The best sits under the clock on phones (no room beside it), to its left from sm up. -->
      <div v-if="showTimer" class="flex flex-col items-center sm:flex-row-reverse sm:gap-2">
        <span
          data-testid="timer"
          class="text-base font-bold text-zinc-900 tabular-nums 3xl:text-xl dark:text-zinc-100"
          >{{ formattedTime }}</span
        >
        <!-- Struck through once the clock passes it, so it doesn't rely on colour alone. -->
        <span
          v-if="bestTime"
          data-testid="best-time"
          :data-past="pastBest"
          class="text-[0.625rem] leading-none font-semibold text-zinc-500 tabular-nums sm:text-[0.6875rem]"
          :class="{ 'line-through decoration-rose-500/70': pastBest }"
          >{{ $t(challenge ? "game.toBeat" : "game.best", { time: bestTime })
          }}<span v-if="pastBest" class="sr-only">
            {{ $t(challenge ? "game.toBeatPassed" : "game.bestPassed") }}</span
          ></span
        >
      </div>
      <!-- A quarter turn clockwise, to see the position another way (rows scan easier). -->
      <button
        data-testid="turn-board"
        @click="$emit('turn')"
        :aria-label="$t('game.turn')"
        :title="`${$t('game.turn')} (R)`"
        class="rounded p-1 transition-colors hover:bg-zinc-200 dark:hover:bg-zinc-800"
      >
        <AppIcon
          class="h-4 w-4 text-zinc-600 dark:text-zinc-400"
          path="M20 12a8 8 0 1 1-8-8m0 0L9 1m3 3L9 7"
        />
      </button>
      <button
        @click="$emit('toggle-pause')"
        :aria-label="isPaused ? $t('game.resume') : $t('game.pause')"
        class="rounded p-1 transition-colors hover:bg-zinc-200 dark:hover:bg-zinc-800"
      >
        <AppIcon
          v-if="!isPaused"
          class="h-4 w-4 text-violet-600 dark:text-violet-400"
          path="M10 9v6m4-6v6m7-3a9 9 0 11-18 0 9 9 0 0118 0z"
        />
        <AppIcon
          v-else
          class="h-4 w-4 text-emerald-600 dark:text-emerald-400"
          path="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"
        />
      </button>
    </div>

    <!-- Mistakes, and the hints from the first one on (under them on phones, like the best time) -->
    <div
      v-if="showMistakes || hints"
      class="flex shrink-0 flex-col items-end text-xs leading-tight text-zinc-600 3xl:text-sm sm:flex-row sm:items-center sm:gap-2 dark:text-zinc-400"
    >
      <div v-if="showMistakes" class="flex items-center gap-1">
        <span>{{ $t("game.mistakes") }}:</span>
        <span class="font-bold text-rose-600 dark:text-rose-400">{{ mistakes }}</span>
        <span v-if="maxMistakes">/ {{ maxMistakes }}</span>
      </div>
      <div
        v-if="hints"
        data-testid="hints-used"
        :title="$t('game.hintsUsed', { n: hints })"
        class="flex items-center gap-0.5 font-bold text-amber-700 tabular-nums dark:text-amber-400"
      >
        <AppIcon class="h-3.5 w-3.5 sm:h-4 sm:w-4" :path="BULB" />
        <span aria-hidden="true">{{ hints }}</span>
        <span class="sr-only">{{ $t("game.hintsUsed", { n: hints }) }}</span>
      </div>
    </div>

    <!-- On the panel's bottom edge, so it takes no room. -->
    <div
      v-if="progress"
      role="progressbar"
      data-testid="progress"
      :aria-label="$t('game.progress')"
      :aria-valuenow="progress.done"
      aria-valuemin="0"
      :aria-valuemax="progress.total"
      :aria-valuetext="$t('game.left', { n: progress.total - progress.done })"
      class="pointer-events-none absolute inset-x-1.5 bottom-0.5 h-[3px] overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
    >
      <div
        class="h-full w-full origin-left rounded-full bg-violet-600 transition-transform duration-300 dark:bg-violet-400"
        :style="{ transform: `scaleX(${progress.total ? progress.done / progress.total : 1})` }"
      />
    </div>
    <!-- Only for show, so not read out; over the panel's edge, never over the board. -->
    <Transition name="spot">
      <span
        v-if="combo"
        aria-hidden="true"
        data-testid="combo"
        class="pointer-events-none absolute -top-2 left-1/2 z-30 -translate-x-1/2 rounded-full border border-amber-600/50 bg-amber-100 px-2 text-xs font-black text-amber-800 tabular-nums shadow-sm dark:border-amber-400/50 dark:bg-amber-950 dark:text-amber-200"
      >
        {{ $t("game.combo", { n: combo }) }}
      </span>
    </Transition>
  </div>
</template>
