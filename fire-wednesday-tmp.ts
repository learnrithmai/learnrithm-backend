import { runDailyAssignmentGenerationForCohort } from "./src/services/scheduler/dailyAssignmentGenerator";
(async () => {
  console.log("FIRING missed Wednesday assignment generation...");
  const stats = await runDailyAssignmentGenerationForCohort();
  console.log("DONE:", JSON.stringify(stats));
  process.exit(0);
})().catch(e => { console.error("ERR:", e.message?.slice(0, 300)); process.exit(1); });
