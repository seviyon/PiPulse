import { expect, test } from './fixtures.js';

// A rule with a long message that raises at once: the longest a tile has to hold.
test.use({
  serverOptions: {
    alertsFile: {
      rules: [
        {
          id: 'long_message',
          metric: 'cpu_temperature',
          atLeast: 50,
          for: '0s',
          severity: 'warning',
          message: 'Under a long status message that has to wrap inside its tile'
        }
      ]
    }
  }
});

test('a long status and alert line stay inside their tile', async ({ page, server }) => {
  server.setReadings({ cpu_temperature: 60 });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');

  const tile = page.getByRole('region', { name: 'CPU temperature', exact: true });
  await expect(tile).toContainText('Alert since', { timeout: 15_000 });

  const box = (await tile.boundingBox())!;
  for (const part of [tile.locator('.status'), tile.locator('.alert-line')]) {
    const inner = (await part.boundingBox())!;
    expect(inner.x + inner.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
});
