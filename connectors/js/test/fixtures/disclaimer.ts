// Echoes ctx.disclaimerUrl of `schedule` (through the analysis config) and of `run`.
import { config, defineTask, z, type Context } from "@scantor/connector";

const disclaimer = (ctx: Context): string => ctx.disclaimerUrl ?? "none";

export default defineTask({
  analysisConfig: config({ scheduled: z.string().default("") }),
  result: z.object({ scheduled: z.string(), run: z.string() }),
  *schedule(ctx) {
    yield { scheduled: disclaimer(ctx) };
  },
  run: (ctx, analysisConfig) => ({ scheduled: analysisConfig.scheduled, run: disclaimer(ctx) }),
});
