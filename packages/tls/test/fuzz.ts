/** fast-check settings: the same inputs every run unless the environment asks for others. */
export const fuzz = (runs: number): { seed: number; numRuns: number } => ({
  seed: Number(process.env['PIPULSE_FUZZ_SEED'] || 20261204),
  numRuns: Number(process.env['PIPULSE_FUZZ_RUNS'] || runs)
});
