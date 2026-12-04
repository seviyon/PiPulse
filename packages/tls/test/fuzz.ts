/** An override that isn't a usable number would leave fast-check passing with no runs at all. */
const override = (name: string, fallback: number, smallest: number): number => {
  const text = process.env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (text.trim() === '' || !Number.isSafeInteger(value) || value < smallest) {
    const wanted = smallest > 0 ? 'a positive integer' : 'an integer';
    throw new Error(`${name} must be ${wanted}, not ${JSON.stringify(text)}`);
  }
  return value;
};

/** fast-check settings: the same inputs every run unless the environment asks for others. */
export const fuzz = (runs: number): { seed: number; numRuns: number } => ({
  seed: override('PIPULSE_FUZZ_SEED', 20261204, Number.MIN_SAFE_INTEGER),
  numRuns: override('PIPULSE_FUZZ_RUNS', runs, 1)
});
