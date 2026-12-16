import { useAchievements } from "../composables/useAchievements";
import { readPlayerStats } from "../composables/usePlayerStats";
import { initWavedash, resumeFromCloud, saveToCloud, syncFromCloud } from "../utils/wavedash";

// On Wavedash the platform shows its own loader until init(); elsewhere all of this is a no-op.
export default defineNuxtPlugin(async (nuxtApp) => {
  // Nuxt mounts the app only after this resolves, so a cloud restore lands before any composable
  // reads localStorage. The platform loader covers the wait.
  await syncFromCloud();
  nuxtApp.hook("app:mounted", () => {
    initWavedash(Object.keys(useAchievements().getUnlocked()), readPlayerStats);
  });
  // Left open here while playing on another device: the screen would show (and save) the old game,
  // so start over on the synced data.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) saveToCloud(true);
    else if (await resumeFromCloud()) location.reload();
  });
});
