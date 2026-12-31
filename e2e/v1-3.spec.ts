// The 1.3 release (docs/adr/0073): the ai module, on the same instance as the earlier spec
// files — a new instance of the blog preset, so `ai` is on from the start. Each later 1.3
// feature adds its tests here. The providers are the stand-in of e2e/fake-ai.ts and the
// monitoring engines the one of e2e/fake-engines.ts, behind one port; nothing leaves the
// machine and nothing is spent.
import { createServer, type Server } from 'node:http';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E } from './config.ts';
import { acceptConfirms } from './confirm.ts';
import { createFakeAi, FAKE_AI_USAGE } from './fake-ai.ts';
import { createFakeEngines } from './fake-engines.ts';
import { logIn } from './login.ts';
import { closeToasts, expectToast, expectToastWith } from './toast.ts';

test.describe.configure({ mode: 'serial' });

const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

const AI = `http://127.0.0.1:${E2E.turnstilePort}/ai`;

/**
 * Runs a case and then its clean-up steps, each of them whether or not what came before
 * passed — a `try … finally` whose clean-up cannot hide why the case failed: the first error
 * is the one reported. A case that fails in the middle so leaves nothing behind that would
 * fail the cases after it.
 */
async function withCleanUp(
  run: () => Promise<void>,
  ...cleanUps: (() => Promise<void>)[]
): Promise<void> {
  const errors: unknown[] = [];
  for (const step of [run, ...cleanUps]) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

/** Stops a stand-in. */
const closeServer = (server: Server) => async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};

/**
 * Deletes everything a page lists, one after the other. The page has just been loaded and
 * nothing works in the background on what it lists, so the number read once is all there is.
 */
async function removeEach(page: Page, items: Locator, button: RegExp): Promise<void> {
  for (let left = await items.count(); left > 0; left -= 1) {
    await items.first().getByRole('button', { name: button }).click();
    await expect(items).toHaveCount(left - 1);
    await closeToasts(page);
  }
}

/** A post, a page or a category a case made, and the button that deletes it. */
interface Made {
  url: string;
  button: 'Delete post' | 'Delete page' | 'Delete category';
}

/**
 * The clean-up of every case here: leaves the AI module the way the next case expects to
 * find it — on, without providers, monthly limit, facts, words, style note, changed
 * templates, writing records or translation records — and deletes the content the case made.
 * It looks at what is there instead of assuming how far the case got, so it also works after
 * a case that failed in the middle. Each page is read right after it loaded: what it shows
 * then is what is saved.
 */
async function tidyAi(page: Page, made: readonly Made[] = []): Promise<void> {
  await page.context().clearCookies();
  await logIn(page, E2E.admin);

  await page.goto('/settings/modules');
  const moduleRow = page.locator('li[data-module="ai"]');
  await expect(moduleRow).toBeVisible();
  const switchOn = moduleRow.getByRole('button', { name: 'Switch on AI' });
  if ((await switchOn.count()) > 0) {
    await switchOn.click();
    await expectToast(page, 'The module is on.');
  }

  for (const { url, button } of made) {
    // Gone already when the case got as far as deleting it itself.
    if (!(await page.goto(url))?.ok()) continue;
    if ((await page.getByRole('button', { name: button }).count()) === 0) continue;
    await page.getByRole('button', { name: button }).click();
    await expectToastWith(page, /deleted/i);
  }

  await page.goto('/ai/writing');
  await removeEach(page, page.getByTestId('ai-writing-record'), /^Delete “/);
  await expect(page.getByTestId('ai-writing-empty')).toBeVisible();
  await page.goto('/ai/translations');
  await removeEach(
    page,
    page.getByTestId('ai-translation-record'),
    /^Remove the record of translating/,
  );
  await expect(page.getByTestId('ai-translations-empty')).toBeVisible();

  await page.goto('/ai/facts');
  await removeEach(page, page.getByTestId('ai-fact'), /^Delete “/);
  await expect(page.getByTestId('ai-facts-empty')).toBeVisible();
  const terms = page.getByTestId('ai-keep-terms');
  if ((await terms.locator('textarea[name=terms]').inputValue()) !== '') {
    await terms.locator('textarea[name=terms]').fill('');
    await terms.getByRole('button', { name: 'Save the list' }).click();
    await expectToast(page, 'Words saved.');
  }

  await page.goto('/ai/prompts');
  const options = page.getByTestId('ai-prompt-options');
  if (
    (await options.locator('select[name=language]').inputValue()) !== 'en' ||
    (await options.locator('textarea[name=style]').inputValue()) !== ''
  ) {
    await options.locator('select[name=language]').selectOption('en');
    await options.locator('textarea[name=style]').fill('');
    await options.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToast(page, 'Prompt language and writing style saved.');
  }
  const changed = page.getByRole('button', { name: /^Reset “/ });
  for (let left = await changed.count(); left > 0; left -= 1) {
    await changed.first().click();
    await expect(changed).toHaveCount(left - 1);
    await closeToasts(page);
  }

  await page.goto('/ai/usage');
  if ((await page.locator('#aiLimit').inputValue()) !== '') {
    await page.locator('#aiLimit').fill('');
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expectToast(page, 'Monthly cost limit saved.');
  }

  await page.goto('/ai');
  await removeEach(page, page.getByTestId('ai-providers').locator('[data-provider]'), /^Delete /);
  await expect(page.getByTestId('ai-providers-empty')).toBeVisible();
}

// docs/acceptance/1.3.md, A1 (docs/adr/0074): the switch, a provider entered by hand, the
// connection test, the defaults, a provider imported from citation monitoring with its key
// imported again later, the monthly limit, the system status, and who may see any of it.
test('AI providers: the switch, a provider, its test, the import from monitoring and the limit', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const ai = createFakeAi();
  const engines = createFakeEngines({
    site: E2E.site,
    brand: 'Bluepax E2E',
    competitor: 'Rivalco',
  });
  // Both stand-ins behind the one port the instance is pointed at.
  const server = createServer((request, response) => {
    const target = request.url?.startsWith('/ai/') ? ai.server : engines.server;
    target.emit('request', request, response);
  });
  await new Promise<void>((resolve) =>
    server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);

  const moduleRow = page.locator('li[data-module="ai"]');
  const providers = page.getByTestId('ai-providers');
  const provider = (name: string) => providers.locator(`[data-provider="${name}"]`);
  const add = page.getByTestId('ai-provider-new');
  const importCard = page.getByTestId('ai-import');
  const defaults = page.getByTestId('ai-defaults');
  const status = page.getByTestId('system-status').locator('li', { hasText: 'AI providers' });
  const geoEngine = page.getByTestId('insights-geo-engines').locator('[data-engine="openai"]');
  const calls = page.getByTestId('ai-calls').locator('tbody tr');
  const monthCost = page.getByTestId('ai-month-cost');
  const testNoList = () =>
    provider('No list').getByRole('button', { name: 'Test connection of No list' }).click();
  /**
   * What this UTC month cost so far, as the usage page (open now) writes it: below a dollar
   * with four places, rounded up.
   */
  const monthSpent = async () => {
    const text = /Estimated cost this month: US\$(\d+(?:\.\d+)?)/.exec(await monthCost.innerText());
    expect(text, 'the usage page says what this month cost').not.toBeNull();
    return text![1]!;
  };
  const saveLimit = async (limit: string) => {
    await page.locator('#aiLimit').fill(limit);
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expectToast(page, 'Monthly cost limit saved.');
  };
  const utcMonth = () => new Date().toISOString().slice(0, 7);
  // Left for the cases after this one: no provider, no limit, and no engine of this case in
  // citation monitoring.
  const tidy = async () => {
    await tidyAi(page);
    await page.goto('/insights/settings');
    await expect(geoEngine).toBeVisible();
    const remove = page
      .getByTestId('insights-geo-engines')
      .getByRole('button', { name: 'Remove OpenAI', exact: true });
    if ((await remove.count()) > 0) {
      await remove.click();
      await expectToastWith(page, 'Engine removed');
    }
  };
  const engineKey = async (apiKey: string) => {
    await page.goto('/insights/settings');
    // The form of an engine that has a key is folded away. Whether it is, is asked until the
    // answer holds: once the fold is open the field shows, and a click that came too early
    // for the page (or closed the fold again) is made up for by the next round.
    const keyField = geoEngine.locator('input[name=apiKey]');
    await expect(geoEngine.locator('details')).toBeAttached();
    await expect(async () => {
      if ((await geoEngine.locator('details').getAttribute('open')) === null) {
        await geoEngine.locator('summary').click();
      }
      await expect(keyField).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await keyField.fill(apiKey);
    await geoEngine.getByRole('button', { name: 'Save OpenAI', exact: true }).click();
    await expectToastWith(page, 'Engine saved');
    await geoEngine.getByRole('button', { name: 'Test OpenAI', exact: true }).click();
    await expectToastWith(page, 'Test passed');
  };

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);

      // The switch: off, the menu entry, the pages and the actions are gone, also for the admin.
      await page.goto('/settings/modules');
      await expect(moduleRow.getByText('On', { exact: true })).toBeVisible();
      await expect(page.locator('nav a[href="/ai/writing"]').first()).toBeVisible();
      await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
      await expectToast(page, 'The module is off. Its data is kept.');
      await expect(page.locator('nav a[href^="/ai"]')).toHaveCount(0);
      expect((await page.goto('/ai'))?.status()).toBe(404);
      expect((await page.goto('/ai/usage'))?.status()).toBe(404);
      expect((await post(page, '/ai?/save', { name: 'While off' })).status()).toBe(404);
      await page.goto('/about');
      await expect(status).toHaveCount(0);
      await page.goto('/users/roles');
      await expect(page.locator('input[name=permission][value="ai.use"]')).toHaveCount(0);

      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch on AI' }).click();
      await expectToast(page, 'The module is on.');
      await page.goto('/users/roles');
      await expect(page.locator('input[name=permission][value="ai.use"]').first()).toBeVisible();
      await page.goto('/about');
      await expect(status).toContainText('No AI provider has been added yet');

      // Nothing set up: no provider, nothing to choose, nothing to import.
      // The menu entry leads to writing, the first tab; the providers are one tab further.
      await page.locator('nav a[href="/ai/writing"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'AI' })).toBeVisible();
      await page.getByRole('link', { name: 'Providers', exact: true }).click();
      await expect(page).toHaveURL(`${E2E.cms}/ai`);
      await expect(page.getByTestId('ai-providers-empty')).toBeVisible();
      await expect(page.getByTestId('ai-defaults-empty')).toBeVisible();
      await expect(importCard).toHaveCount(0);

      // A provider by hand. What cannot be one is said in words, and the form keeps what was typed.
      await add.locator('input[name=name]').fill('Gateway');
      await add.locator('input[name=baseUrl]').fill('http://192.168.1.20:11434/v1');
      await add.locator('input[name=apiKey]').fill('sk-bad-key-e2e-0001');
      await add.locator('textarea[name=models]').fill('gpt-6.2-sol\nmy-model, 1.5, 6\nmystery');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToastWith(page, 'must be a public HTTPS address');
      await expect(add.locator('input[name=name]')).toHaveValue('Gateway');
      await add.locator('input[name=baseUrl]').fill(`${AI}/custom/v1`);
      await add.locator('input[name=apiKey]').fill('sk-bad-key-e2e-0001');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      const gateway = provider('Gateway');
      await expect(gateway.locator('[data-provider-state]')).toHaveText('Not tested');
      await expect(gateway.locator('[data-provider-key]')).toHaveText('••••0001');
      await expect(gateway.locator('[data-model="gpt-6.2-sol"]')).toContainText(
        'input $2 / output $10',
      );
      await expect(gateway.locator('[data-model="my-model"]')).toContainText(
        'input $1.5 / output $6',
      );
      await expect(gateway.locator('[data-model="mystery"]')).toContainText('Unpriced');
      // The new provider's form starts over, and the key is nowhere in the page.
      await expect(add.locator('input[name=name]')).toHaveValue('');
      expect(await page.content()).not.toContain('sk-bad-key');

      // The test: a key the provider rejects fails it, with the reason, without a reload.
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'does not accept this API key');
      await expect(gateway.locator('[data-provider-state]')).toHaveText('Test failed');
      await expect(gateway.locator('[data-provider-test]')).toContainText(
        'does not accept this API key',
      );
      await expect(page.getByTestId('ai-defaults-empty')).toBeVisible();

      // Another key: tested again, it passes, and says which models the provider does not list.
      await gateway.locator('summary').click();
      await gateway.locator('input[name=apiKey]').fill('sk-e2e-gateway-key-A1B2');
      await gateway.getByRole('button', { name: 'Save Gateway' }).click();
      await expectToast(page, 'Provider saved.');
      await expect(gateway.locator('[data-provider-state]')).toHaveText('Not tested');
      await expect(gateway.locator('[data-provider-key]')).toHaveText('••••A1B2');
      await expect(gateway.locator('input[name=apiKey]')).toHaveValue('');
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'The connection test passed', 'not in the provider');
      await expect(gateway.locator('[data-provider-state]')).toHaveText('Test passed');
      await expect(gateway.locator('[data-provider-test]')).toContainText('my-model, mystery');
      expect(ai.state.requests.at(-1)).toMatchObject({
        name: 'custom',
        call: 'models',
        key: 'sk-e2e-gateway-key-A1B2',
      });
      // The list of models costs nothing: no call was made.
      expect(ai.state.requests.filter((r) => r.call === 'complete')).toEqual([]);

      // Tested, it can be the default of a task.
      await defaults
        .locator('select[name=writing]')
        .selectOption({ label: 'Gateway · gpt-6.2-sol' });
      await defaults
        .locator('select[name=translation]')
        .selectOption({ label: 'Gateway · mystery' });
      await defaults.getByRole('button', { name: 'Save default models' }).click();
      await expectToast(page, 'Default models saved.');
      await page.reload();
      await expect(defaults.locator('select[name=writing] option:checked')).toHaveText(
        'Gateway · gpt-6.2-sol',
      );
      await page.goto('/about');
      await expect(status).toContainText('Providers: 1;');
      await expect(status).not.toContainText('has not passed');

      // "Import from citation monitoring": offered once an engine there passed its test.
      await engineKey('sk-e2e-openai-key-C3D4');
      await page.goto('/ai');
      await expect(importCard.locator('[data-import]')).toHaveCount(1);
      await expect(importCard.locator('[data-import="openai"]')).toContainText('••••C3D4');
      await importCard.getByRole('button', { name: 'Import OpenAI' }).click();
      await expectToast(page, 'Imported, and the connection test passed.');
      const openai = provider('OpenAI');
      await expect(openai.locator('[data-provider-state]')).toHaveText('Test passed');
      await expect(openai.locator('[data-provider-key]')).toHaveText('••••C3D4');
      await expect(openai).toContainText('From citation monitoring');
      await expect(openai.locator('[data-model="gpt-6.2-sol"]')).toBeVisible();
      await expect(importCard.locator('[data-import="openai"]')).toContainText('Imported');
      await expect(importCard.getByRole('button', { name: 'Import OpenAI' })).toHaveCount(0);
      // The copied key is what the provider is asked with, at the engine's official address
      // (here its stand-in).
      expect(ai.state.requests.at(-1)).toMatchObject({
        name: 'openai',
        call: 'models',
        key: 'sk-e2e-openai-key-C3D4',
      });
      expect(await page.content()).not.toContain('sk-e2e-openai');

      // Afterwards the two are independent: the engine gets another key, the provider keeps
      // its own until the key is imported again.
      await engineKey('sk-e2e-openai-key-E5F6');
      await page.goto('/ai');
      await expect(openai.locator('[data-provider-key]')).toHaveText('••••C3D4');
      await expect(openai.locator('[data-provider-state]')).toHaveText('Test passed');
      await openai.getByRole('button', { name: 'Import key of OpenAI again' }).click();
      await expectToast(page, 'The key was imported again, and the connection test passed.');
      expect(dialogs.at(-1)).toContain('Replace the key of OpenAI');
      await expect(openai.locator('[data-provider-key]')).toHaveText('••••E5F6');
      expect(ai.state.requests.at(-1)).toMatchObject({
        name: 'openai',
        key: 'sk-e2e-openai-key-E5F6',
      });
      // The engine is removed from monitoring: the provider stays, and still passes its test.
      await page.goto('/insights/settings');
      await page
        .getByTestId('insights-geo-engines')
        .getByRole('button', { name: 'Remove OpenAI', exact: true })
        .click();
      await expectToastWith(page, 'Engine removed');
      await page.goto('/ai');
      await expect(importCard).toHaveCount(0);
      await expect(openai.locator('[data-provider-key]')).toHaveText('••••E5F6');
      await expect(openai.getByRole('button', { name: 'Import key of OpenAI again' })).toHaveCount(
        0,
      );
      await openai.getByRole('button', { name: 'Test connection of OpenAI' }).click();
      await expectToast(page, 'The connection test passed.');

      // The usage: a provider without a list of models is tested with one short message, which
      // is a call like any other — recorded with its tokens and estimated cost. Its model has
      // prices of its own, high enough that this one short call costs more than a cent, the
      // smallest step of the monthly limit. No amount is written down here: each is read from
      // the page, so neither the price list nor the way a call is costed is repeated.
      await add.locator('input[name=name]').fill('No list');
      await add.locator('input[name=baseUrl]').fill(`${AI}/nolist/v1`);
      await add.locator('input[name=apiKey]').fill('sk-e2e-nolist-key-G7H8');
      await add.locator('textarea[name=models]').fill('pricey-model, 60, 300');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      await expect(provider('No list').locator('[data-model="pricey-model"]')).toContainText(
        'input $60 / output $300',
      );
      // What is there before the first call: no record (the tests above only read a provider's
      // list of models), unless an earlier case left some, and whatever this month cost.
      await page.getByRole('link', { name: 'Usage', exact: true }).click();
      await expect(page).toHaveURL(/\/ai\/usage$/);
      await expect(monthCost).toContainText('No limit is set');
      const callsBefore = await calls.count();
      const spentBefore = Number(await monthSpent());
      await page.goto('/ai');
      await testNoList();
      await expectToast(page, 'The connection test passed.');
      await page.goto('/ai/usage');
      await expect(calls).toHaveCount(callsBefore + 1);
      await expect(calls.first()).toContainText('Connection test');
      await expect(calls.first()).toContainText(E2E.admin.name);
      await expect(calls.first()).toContainText('No list');
      await expect(calls.first()).toContainText(
        `${FAKE_AI_USAGE.input.toLocaleString('en-US')} / ${FAKE_AI_USAGE.output.toLocaleString('en-US')}`,
      );
      await expect(calls.first().locator('[data-call-status="ok"]')).toBeVisible();
      // It cost something, and the month's cost grew by it (both are rounded up to four places).
      const callCost = /US\$(\d+\.\d+)/.exec(await calls.first().innerText());
      expect(callCost, 'the record says what the call cost').not.toBeNull();
      expect(Number(callCost![1])).toBeGreaterThan(0);
      await expect(monthCost).toContainText('No limit is set');
      expect(Number(await monthSpent()) - spentBefore).toBeCloseTo(Number(callCost![1]), 3);

      // The monthly limit: what cannot be an amount is said at the field.
      await page.locator('#aiLimit').fill('a lot');
      await page.getByRole('button', { name: 'Save limit' }).click();
      await expect(page.locator('#aiLimit')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('alert').filter({ hasText: 'Enter an amount' })).toBeVisible();

      // Under the limit a call goes through; once the month has cost what the limit allows,
      // the next call is refused with a clear reason before anything is sent, and the usage
      // page and the system status say so.
      //
      // The limit counts a UTC month, and a run can pass the start of one. So the scenario
      // assumes nothing about what was spent before: it reads this month's cost from the page
      // and sets both limits (whole cents) from it — first a dollar above, then down to what
      // the month has cost. Should the month change while it runs, which is the only way its
      // amounts can stop adding up, it is run once more, in the new month, reading everything
      // again.
      const limitScenario = async () => {
        await page.goto('/ai/usage');
        const records = await calls.count();
        const roomy = (Math.floor(Number(await monthSpent()) * 100) / 100 + 1).toFixed(2);
        await saveLimit(roomy);
        await expect(monthCost).toContainText(`of the US$${roomy} limit`);
        await expect(page.getByTestId('ai-capped')).toHaveCount(0);
        await page.goto('/ai');
        let asked = ai.state.requests.length;
        await testNoList();
        await expectToast(page, 'The connection test passed.');
        await expect(provider('No list').locator('[data-provider-state]')).toHaveText(
          'Test passed',
        );
        expect(ai.state.requests.slice(asked).filter((r) => r.call === 'complete')).toHaveLength(1);

        // The limit comes down to the whole cents the month has cost (the page rounds the cost
        // up in its last place, which is left out here): the month is at its limit.
        await page.goto('/ai/usage');
        const spent = await monthSpent();
        const reached = (Math.floor((Number(spent) - 0.0001) * 100 + 1e-6) / 100).toFixed(2);
        expect(
          Number(reached),
          'the calls of this month cost at least a cent, the smallest limit',
        ).toBeGreaterThanOrEqual(0.01);
        await saveLimit(reached);
        await expect(monthCost).toContainText(`US$${spent} of the US$${reached} limit`);
        await expect(page.getByTestId('ai-capped')).toBeVisible();
        await page.goto('/ai');
        asked = ai.state.requests.length;
        await testNoList();
        await expectToastWith(page, 'The AI cost limit of this month is reached');
        await expect(provider('No list').locator('[data-provider-state]')).toHaveText(
          'Test failed',
        );
        // Refused before anything was sent to the model: the test is over, and no message
        // arrived (only the question for the list of models, which costs nothing).
        expect(ai.state.requests.slice(asked).filter((r) => r.call === 'complete')).toEqual([]);

        // The refusal is a record of its own and cost nothing.
        await page.goto('/ai/usage');
        await expect(page.getByTestId('ai-capped')).toBeVisible();
        await expect(monthCost).toContainText(`US$${spent} of the US$${reached} limit`);
        await expect(calls).toHaveCount(records + 2);
        await expect(calls.first()).toContainText('The AI cost limit of this month');
        await expect(
          page.getByTestId('ai-models').locator('tbody tr').filter({ hasText: 'No list' }),
        ).toContainText('(1 failed)');
        await page.goto('/about');
        await expect(status).toContainText('Providers: 3;');
        await expect(status).toContainText(`US$${reached} limit`);
        await expect(status).toContainText('The AI cost limit of this month is reached');
      };
      const startedIn = utcMonth();
      try {
        await limitScenario();
      } catch (error) {
        if (utcMonth() === startedIn) throw error;
        await limitScenario();
      }
      await page.goto('/ai/usage');
      await saveLimit('');
      await expect(monthCost).toContainText('No limit is set');

      // Deleting a provider asks first, and takes the default that named it along.
      await page.goto('/ai');
      await gateway.getByRole('button', { name: 'Delete Gateway' }).click();
      await expectToast(page, 'Provider deleted.');
      expect(dialogs.at(-1)).toContain('Delete the provider Gateway?');
      await expect(gateway).toHaveCount(0);
      await expect(defaults.locator('select[name=writing] option:checked')).toHaveText('None');

      // Editors may use AI, and see nothing of its providers, keys, usage or actions.
      await page.context().clearCookies();
      await logIn(page, E2E.editor);
      await expect(page.locator('nav a[href="/ai"]')).toHaveCount(0);
      expect((await page.goto('/ai'))?.status()).toBe(403);
      expect((await page.goto('/ai/usage'))?.status()).toBe(403);
      for (const action of ['save', 'remove', 'test', 'defaults', 'import', 'reimport']) {
        expect((await post(page, `/ai?/${action}`, {})).status(), action).toBe(403);
      }
      expect((await post(page, '/ai/usage?/limit', { monthlyLimit: '5' })).status()).toBe(403);
      await page.context().clearCookies();
      await logIn(page, E2E.admin);

      // What was done is in the audit log, without any key.
      await page.goto('/users/audit');
      for (const action of ['ai.provider_create', 'ai.provider_import', 'ai.provider_reimport']) {
        await expect(page.getByText(action).first()).toBeVisible();
      }
      expect(await page.content()).not.toContain('sk-e2e');
    },
    tidy,
    closeServer(server),
  );
});

// docs/acceptance/1.3.md, B (docs/adr/0075): the brand fact library — a fact, the site data
// brought along, the words not to translate — maintained by an editor too; and the prompt
// templates — a refused edit, a saved one, the preview with the real facts, the reset and the
// prompt language — for admins only. No model is called anywhere here.
test('AI facts and prompts: a fact, a changed template with its preview, and the reset', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);
  const add = page.getByTestId('ai-fact-new');
  const auto = page.getByTestId('ai-fact-auto');
  const sources = page.getByTestId('ai-fact-sources');
  const terms = page.getByTestId('ai-keep-terms');
  const outline = page.getByTestId('ai-prompt-outline');
  const outlineText = page.locator('#prompt-outline');

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);
      await page.goto('/ai');
      await page.getByRole('link', { name: 'Facts', exact: true }).click();
      await expect(page).toHaveURL(`${E2E.cms}/ai/facts`);
      await expect(page.getByTestId('ai-facts-empty')).toBeVisible();
      await expect(page.getByTestId('ai-facts-used')).toContainText('0 of 100 facts');

      // A fact, in its group; the form starts over.
      await add.locator('select[name=group]').selectOption('standards');
      await add.locator('input[name=name]').fill('Quality system');
      await add.locator('textarea[name=text]').fill('Certified to ISO 9001:2015 since 2016.');
      await add.getByRole('button', { name: 'Add', exact: true }).click();
      await expectToast(page, 'Fact added.');
      const group = page.getByTestId('ai-fact-group-standards');
      await expect(
        group.getByRole('heading', { name: 'Certifications and standards' }),
      ).toBeVisible();
      await expect(group.getByTestId('ai-fact')).toContainText(
        'Certified to ISO 9001:2015 since 2016.',
      );
      await expect(add.locator('input[name=name]')).toHaveValue('');
      await expect(page.getByTestId('ai-facts-used')).toContainText('1 of 100 facts, 38 of 20,000');

      // Changing it keeps what was typed and shows the new text.
      const fact = group.getByTestId('ai-fact');
      await fact.locator('summary').click();
      await fact
        .locator('textarea[name=text]')
        .fill('Certified to ISO 9001:2015 and ISO 14001:2015.');
      await fact.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Fact saved.');
      await expect(fact.locator('p').nth(1)).toHaveText(
        'Certified to ISO 9001:2015 and ISO 14001:2015.',
      );

      // What the site already knows is brought along, and can be switched off by kind.
      await expect(auto).toContainText('Site name');
      await sources.locator('input[name=source][value=site]').uncheck();
      await sources.getByRole('button', { name: 'Save the switches' }).click();
      await expectToast(page, 'Switches saved.');
      await expect(auto).not.toContainText('Site name');
      await sources.locator('input[name=source][value=site]').check();
      await sources.getByRole('button', { name: 'Save the switches' }).click();
      await expectToast(page, 'Switches saved.');
      await expect(auto).toContainText('Site name');

      // The words a translation leaves alone; a repeated one is kept once.
      await terms
        .locator('textarea[name=terms]')
        .fill('FlowMaster 3000\nflowmaster 3000\nAquaSeal');
      await terms.getByRole('button', { name: 'Save the list' }).click();
      await expectToast(page, 'Words saved.');
      await expect(terms.locator('textarea[name=terms]')).toHaveValue('FlowMaster 3000\nAquaSeal');

      // The prompt templates: built-in until somebody changes one.
      await page.getByRole('link', { name: 'Prompts', exact: true }).click();
      await expect(page).toHaveURL(`${E2E.cms}/ai/prompts`);
      await expect(outline.getByTestId('ai-prompt-status')).toHaveText('Built-in');
      const builtIn = await outlineText.inputValue();
      expect(builtIn).toContain('You are an editor planning an article');

      // A template without a required placeholder, or with one it does not have, is not saved.
      await outlineText.fill('Write an outline about {{topic}} with {{outline}}.');
      await outline.getByRole('button', { name: 'Save “Outline”' }).click();
      await expectToast(page, 'The template was not saved; see the note below it.');
      await expect(outline.getByTestId('ai-prompt-issues')).toContainText(
        'Required placeholders are missing: {{language}}',
      );
      await expect(outline.getByTestId('ai-prompt-issues')).toContainText(
        'This template has no such placeholders: {{outline}}',
      );
      // What was typed is still there to correct.
      await expect(outlineText).toHaveValue('Write an outline about {{topic}} with {{outline}}.');
      await page.reload();
      await expect(outline.getByTestId('ai-prompt-status')).toHaveText('Built-in');
      await expect(outlineText).toHaveValue(builtIn);

      // The preview fills what is typed, saved or not, with example material and the real facts.
      const mine = `${builtIn}\n\nKeep every heading under eight words.`;
      await outlineText.fill(mine);
      await outline.getByRole('button', { name: 'Preview “Outline”' }).click();
      const preview = outline.getByTestId('ai-prompt-preview');
      await expect(preview).toContainText('Topic: How to choose a printer for a small office');
      await expect(preview).toContainText(
        'Quality system: Certified to ISO 9001:2015 and ISO 14001:2015.',
      );
      await expect(preview).toContainText('Keep every heading under eight words.');
      await expect(preview.locator('pre')).not.toContainText('{{');
      await expect(outline.getByTestId('ai-prompt-status')).toHaveText('Built-in');
      await preview.getByRole('button', { name: 'Close the preview' }).click();
      await expect(preview).toHaveCount(0);

      await outline.getByRole('button', { name: 'Save “Outline”' }).click();
      await expectToast(page, 'Template saved.');
      await expect(outline.getByTestId('ai-prompt-status')).toHaveText('Changed');
      await page.reload();
      await expect(outlineText).toHaveValue(mine);
      await expect(outline.getByTestId('ai-prompt-builtin')).toBeVisible();
      await expect(page.getByTestId('ai-prompt-draft').getByTestId('ai-prompt-status')).toHaveText(
        'Built-in',
      );

      // The prompt language switches the unchanged templates; the changed one stays.
      const options = page.getByTestId('ai-prompt-options');
      await options.locator('select[name=language]').selectOption('zh');
      await options.locator('textarea[name=style]').fill('Plain words, short sentences.');
      await options.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Prompt language and writing style saved.');
      await expect(page.locator('#prompt-draft')).toHaveValue(/^你是一名撰稿人/);
      await expect(outlineText).toHaveValue(mine);
      await options.locator('select[name=language]').selectOption('en');
      await options.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Prompt language and writing style saved.');
      await expect(page.locator('#prompt-draft')).toHaveValue(/^You are a writer/);

      // Back to the built-in prompt, after a question.
      await outline.getByRole('button', { name: 'Reset “Outline”' }).click();
      await expectToast(page, 'Template reset to the built-in prompt.');
      expect(dialogs.at(-1)).toContain('Reset the template “Outline” to the built-in prompt?');
      await expect(outline.getByTestId('ai-prompt-status')).toHaveText('Built-in');
      await expect(outlineText).toHaveValue(builtIn);
      await expect(outline.getByTestId('ai-prompt-builtin')).toHaveCount(0);

      // The export of the configuration carries the facts and the style note.
      const exported = await page.request.get('/settings/config/download');
      expect(exported.ok()).toBe(true);
      const yaml = await exported.text();
      expect(yaml).toContain('aiFacts:');
      expect(yaml).toContain('Quality system');
      expect(yaml).toContain('Plain words, short sentences.');

      // Editors may use AI: their menu entry leads to writing, and the fact library, which they
      // maintain, is the tab next to it; the providers, the usage and the prompts stay closed to
      // them.
      await page.context().clearCookies();
      await logIn(page, E2E.editor);
      await expect(page.locator('nav a[href="/ai"]')).toHaveCount(0);
      await page.locator('nav a[href="/ai/writing"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'AI' })).toBeVisible();
      await page.getByRole('link', { name: 'Facts', exact: true }).click();
      await expect(page).toHaveURL(`${E2E.cms}/ai/facts`);
      await expect(page.getByRole('link', { name: 'Prompts', exact: true })).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Providers', exact: true })).toHaveCount(0);
      await expect(fact).toContainText('Certified to ISO 9001:2015 and ISO 14001:2015.');
      await add.locator('input[name=name]').fill('Founded');
      await add.locator('textarea[name=text]').fill('Founded in 2009.');
      await add.getByRole('button', { name: 'Add', exact: true }).click();
      await expectToast(page, 'Fact added.');
      await expect(page.getByTestId('ai-fact-group-brand')).toContainText('Founded in 2009.');
      expect((await page.goto('/ai/prompts'))?.status()).toBe(403);
      for (const action of ['options', 'save', 'reset', 'preview']) {
        expect(
          (await post(page, `/ai/prompts?/${action}`, { key: 'outline' })).status(),
          action,
        ).toBe(403);
      }

      // Deleting asks first.
      await page.goto('/ai/facts');
      await page
        .getByTestId('ai-fact-group-brand')
        .getByRole('button', { name: 'Delete “Founded”' })
        .click();
      await expectToast(page, 'Fact deleted.');
      expect(dialogs.at(-1)).toContain('Delete the fact “Founded”?');
      await expect(page.getByTestId('ai-fact-group-brand')).toHaveCount(0);
      await page.context().clearCookies();
      await logIn(page, E2E.admin);

      // What was done is in the audit log, without what a fact or a template says.
      await page.goto('/users/audit');
      for (const action of [
        'ai.fact_create',
        'ai.fact_delete',
        'ai.prompt_update',
        'ai.prompt_reset',
      ]) {
        await expect(page.getByText(action).first()).toBeVisible();
      }
      expect(await page.content()).not.toContain('Keep every heading');

      // With the module off the pages are gone for everyone; the library is kept.
      const moduleRow = page.locator('li[data-module="ai"]');
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
      await expectToast(page, 'The module is off. Its data is kept.');
      expect((await page.goto('/ai/facts'))?.status()).toBe(404);
      expect((await page.goto('/ai/prompts'))?.status()).toBe(404);
      expect((await post(page, '/ai/facts?/save', { name: 'While off' })).status()).toBe(404);
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch on AI' }).click();
      await expectToast(page, 'The module is on.');
      await page.goto('/ai/facts');
      await expect(fact).toContainText('Certified to ISO 9001:2015 and ISO 14001:2015.');
    },
    () => tidyAi(page),
  );
});

// docs/acceptance/1.3.md, C (docs/adr/0076): AI writing from the topic to the live post — a
// brief, the outline the model writes while the page waits, the draft the worker writes in
// the background, the post it becomes marked as an AI draft, the publication refused until
// someone who may publish confirms the review; and a generation that fails, with its reason,
// tried again by hand.
test('AI writing: a topic, its brief, the draft in the background, and the review before it goes live', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const ai = createFakeAi();
  await new Promise<void>((resolve) =>
    ai.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);
  const completions = () => ai.state.requests.filter((request) => request.call === 'complete');
  const promptOf = (n: number) =>
    (completions().at(n)!.body!.messages as { content: string }[]).at(-1)!.content;

  const providers = page.getByTestId('ai-providers');
  const gateway = providers.locator('[data-provider="Gateway"]');
  const add = page.getByTestId('ai-provider-new');
  const defaults = page.getByTestId('ai-defaults');
  const start = page.getByTestId('ai-writing-new');
  const records = page.getByTestId('ai-writing-record');
  const brief = page.getByTestId('ai-brief-form');
  const status = page.getByTestId('ai-brief-status');
  const outline = page.locator('#brief-outline');
  const made: Made[] = [];

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);

      // Without a model for writing the page says so, and where to choose one.
      await page.goto('/ai/writing');
      await expect(page.getByTestId('ai-writing-model-missing')).toContainText(
        'No model is chosen for writing yet',
      );
      await expect(page.getByTestId('ai-writing-empty')).toBeVisible();
      await expect(page.locator('nav.tabs a[aria-current=page]')).toHaveText('Writing');
      await page
        .getByRole('link', { name: 'Choose the model for writing on the Providers tab.' })
        .click();
      await expect(page).toHaveURL(`${E2E.cms}/ai`);
      await add.locator('input[name=name]').fill('Gateway');
      await add.locator('input[name=baseUrl]').fill(`${AI}/custom/v1`);
      await add.locator('input[name=apiKey]').fill('sk-e2e-writing-0003');
      await add.locator('textarea[name=models]').fill('gpt-6.2-sol');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'The connection test passed');
      await defaults
        .locator('select[name=writing]')
        .selectOption({ label: 'Gateway · gpt-6.2-sol' });
      await defaults.getByRole('button', { name: 'Save default models' }).click();
      await expectToast(page, 'Default models saved.');
      await page.goto('/ai/facts');
      const fact = page.getByTestId('ai-fact-new');
      await fact.locator('input[name=name]').fill('Quality system');
      await fact.locator('textarea[name=text]').fill('Certified to ISO 9001:2015.');
      await fact.getByRole('button', { name: 'Add', exact: true }).click();
      await expectToast(page, 'Fact added.');

      // The editor starts from the list of posts.
      await page.context().clearCookies();
      await logIn(page, E2E.editor);
      await page.goto('/posts');
      await page.getByTestId('posts-ai-write').click();
      await expect(page).toHaveURL(`${E2E.cms}/ai/writing#new`);
      await expect(page.getByTestId('ai-writing-model-missing')).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Providers', exact: true })).toHaveCount(0);

      // A topic becomes a record with a brief to fill in.
      await start.locator('input[name=topic]').fill('Pump sizing');
      await start.getByRole('button', { name: 'Start' }).click();
      await expect(page).toHaveURL(/\/ai\/writing\/[0-9a-f-]{36}$/);
      const record = page.url();
      await expect(page.getByRole('heading', { level: 2, name: 'Pump sizing' })).toBeVisible();
      await expect(status).toHaveText('Being filled in');
      // Nothing to generate a draft from yet.
      await expect(brief.getByRole('button', { name: 'Generate draft' })).toBeDisabled();
      await brief.locator('textarea[name=keywords]').fill('pump sizing, flow rate');
      await brief.locator('textarea[name=intent]').fill('How do I choose a pump?');
      await brief.locator('textarea[name=linkLines]').fill('not a link');
      await brief.getByRole('button', { name: 'Save brief' }).click();
      await expectToast(page, 'Something is not as it should be. Check the marked fields.');
      await expect(brief.getByText('Write each line as “title | path”')).toBeVisible();
      await brief.locator('textarea[name=linkLines]').fill('About us | /en/about');
      await brief.getByRole('button', { name: 'Save brief' }).click();
      await expectToast(page, 'Brief saved.');

      // The outline: the model writes one while the page waits, and it is edited like any text.
      await brief.getByRole('button', { name: 'Generate outline', exact: true }).click();
      await expectToast(page, 'Outline generated. Edit it as you like.');
      await expect(outline).toHaveValue(/What Pump sizing is/);
      expect(promptOf(-1)).toContain('Topic: Pump sizing');
      expect(promptOf(-1)).toContain('pump sizing, flow rate');
      await expect(status).toHaveText('Ready to generate');
      // What is typed and not saved yet goes along when the draft is asked for.
      await outline.fill(`${await outline.inputValue()}\nFAQ\n- Two questions`);

      // The draft: queued, written by the worker, and there without a reload.
      const before = completions().length;
      await brief.getByRole('button', { name: 'Generate draft' }).click();
      await expectToast(page, 'Draft queued.');
      await expect(page.getByTestId('ai-brief-done')).toBeVisible({ timeout: 60_000 });
      await expect(status).toHaveText('Generated');
      expect(completions().length).toBe(before + 1);
      const prompt = promptOf(-1);
      expect(prompt).toContain('FAQ\n- Two questions');
      expect(prompt).toContain('Certified to ISO 9001:2015.');
      expect(prompt).toContain('- About us: /en/about');
      expect(prompt).toContain('<body>');
      await expect(page.getByTestId('ai-brief-done')).toContainText(
        'A diagram that explains Pump sizing',
      );
      // The record no longer changes.
      await expect(brief.getByRole('button', { name: 'Save brief' })).toHaveCount(0);
      await expect(brief.locator('input[name=topic]')).toBeDisabled();
      for (const action of ['save', 'outline', 'generate']) {
        const answer = await post(page, `${record}?/${action}`, { topic: 'Changed', locale: 'en' });
        expect(await answer.json(), action).toMatchObject({ type: 'failure', status: 409 });
      }

      // The post: one language, a draft, marked as written by AI.
      await page.getByTestId('ai-brief-post').click();
      await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}\?locale=en$/);
      const editor = page.url();
      made.push({ url: editor, button: 'Delete post' });
      await expect(page.locator('input[name=title]')).toHaveValue('Pump sizing: a practical guide');
      await expect(page.locator('input[name=slug]')).toHaveValue('pump-sizing');
      await expect(
        page.locator('main').getByText('AI draft', { exact: true }).first(),
      ).toBeVisible();
      await expect(page.getByText('This language version is a draft written by AI.')).toBeVisible();
      const body = page.locator('.ProseMirror').first();
      await expect(body.locator('h2').first()).toHaveText('What it is');
      await expect(body.locator('table')).toHaveCount(1);
      await expect(body.locator('a[href="/en/about"]')).toHaveText('About us');
      await expect(page.getByTestId('post-ai-alts')).toContainText('Image suggestions from AI');
      await page.goto('/posts');
      await expect(
        page.locator('main tr', { hasText: 'Pump sizing: a practical guide' }),
      ).toContainText('AI draft');

      // Not reviewed: it cannot be published or scheduled, whoever asks and however.
      await page.goto(editor);
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'This is an AI draft that nobody has reviewed yet.');
      await expect(
        page.locator('main').getByText('AI draft', { exact: true }).first(),
      ).toBeVisible();
      await page.goto('/posts');
      await expect(
        page.locator('main tr', { hasText: 'Pump sizing: a practical guide' }),
      ).toContainText('Draft');
      await page.goto(editor);

      // Reviewed by someone who may publish — edits typed before the click are kept — and live.
      await page.locator('input[name=title]').fill('Pump sizing, reviewed');
      await page.getByRole('button', { name: 'Mark as reviewed' }).click();
      await expectToast(page, 'Marked as reviewed. It can be published now.');
      expect(dialogs.at(-1)).toContain('Have you checked the text and the facts');
      await expect(page.getByText('AI-written · reviewed').first()).toBeVisible();
      await expect(page.getByText(/Written by AI, reviewed by E2E Editor on/)).toBeVisible();
      await expect(page.locator('input[name=title]')).toHaveValue('Pump sizing, reviewed');
      await expect(page.getByRole('button', { name: 'Mark as reviewed' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'Saved and published.');

      // A generation that fails says why, creates nothing, and is tried again by hand.
      await page.goto('/ai/writing');
      await expect(records).toHaveCount(1);
      await expect(records.first()).toContainText('Generated');
      await start.locator('input[name=topic]').fill('Please garble this');
      await start.getByRole('button', { name: 'Start' }).click();
      await expect(page).toHaveURL(/\/ai\/writing\/[0-9a-f-]{36}$/);
      await outline.fill('One section\n- One point');
      await brief.getByRole('button', { name: 'Generate draft' }).click();
      await expectToast(page, 'Draft queued.');
      await expect(page.getByTestId('ai-brief-failed')).toContainText(
        'The answer is not in the form asked for, or a required part is missing.',
        { timeout: 60_000 },
      );
      await expect(status).toHaveText('Failed');
      await brief.locator('input[name=topic]').fill('Seal types');
      await brief.getByRole('button', { name: 'Try again' }).click();
      await expectToast(page, 'Draft queued.');
      await expect(page.getByTestId('ai-brief-done')).toBeVisible({ timeout: 60_000 });
      const second = await page.getByTestId('ai-brief-post').getAttribute('href');
      made.push({ url: `${E2E.cms}${second}`, button: 'Delete post' });

      // A record copied as a new topic starts over; deleting a record leaves its post.
      await page.getByRole('button', { name: 'Copy as a new topic' }).click();
      await expectToast(page, 'Copied as a new topic.');
      await expect(status).toHaveText('Ready to generate');
      await expect(brief.locator('input[name=topic]')).toHaveValue('Seal types');
      await page.getByRole('button', { name: 'Delete record' }).click();
      await expectToast(page, 'Writing record deleted.');
      expect(dialogs.at(-1)).toContain('Delete the writing record “Seal types”?');
      await expect(records).toHaveCount(2);

      // The audit log has the steps.
      await page.context().clearCookies();
      await logIn(page, E2E.admin);
      await page.goto('/users/audit');
      for (const action of ['ai.brief_create', 'ai.draft_request', 'posts.ai_review']) {
        await expect(page.getByText(action).first()).toBeVisible();
      }

      // With the module off the pages are gone and an unreviewed AI draft still cannot go live.
      const moduleRow = page.locator('li[data-module="ai"]');
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
      await expectToast(page, 'The module is off. Its data is kept.');
      expect((await page.goto('/ai/writing'))?.status()).toBe(404);
      expect((await page.goto(record))?.status()).toBe(404);
      expect((await post(page, '/ai/writing?/create', { topic: 'While off' })).status()).toBe(404);
      await page.goto('/posts');
      await expect(page.getByTestId('posts-ai-write')).toHaveCount(0);
      await page.goto(`${E2E.cms}${second}`);
      await expect(page.getByTestId('post-ai-alts')).toHaveCount(0);
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'This is an AI draft that nobody has reviewed yet.');
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch on AI' }).click();
      await expectToast(page, 'The module is on.');

      // A record outlives its post, and says so.
      for (const address of [editor, `${E2E.cms}${second}`]) {
        await page.goto(address);
        await page.getByRole('button', { name: 'Delete post' }).click();
        await expectToastWith(page, 'The post was deleted.');
      }
      await page.goto('/ai/writing');
      await expect(records.first()).toContainText('Post deleted');
    },
    () => tidyAi(page, made),
    closeServer(ai.server),
  );
});

// docs/acceptance/1.3.md, A4 (docs/adr/0077): the figures and standard numbers of an AI draft
// that its grounding does not hold are marked in the body and listed under it, follow the
// text while it is edited, can be marked as checked one by one, are counted when the review
// is confirmed, and are gone after the review and while the module is off. Nothing of the
// marks is saved with the post.
test('AI check: figures and standards without grounds are marked until the review', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const ai = createFakeAi();
  await new Promise<void>((resolve) =>
    ai.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);

  const gateway = page.getByTestId('ai-providers').locator('[data-provider="Gateway"]');
  const add = page.getByTestId('ai-provider-new');
  const defaults = page.getByTestId('ai-defaults');
  const start = page.getByTestId('ai-writing-new');
  const brief = page.getByTestId('ai-brief-form');
  const check = page.getByTestId('post-ai-check');
  const open = page.getByTestId('post-ai-check-open').locator('li');
  const done = page.getByTestId('post-ai-check-done');
  const body = page.locator('.ProseMirror').first();
  const marked = body.locator('.flagged');
  const moduleRow = page.locator('li[data-module="ai"]');
  const made: Made[] = [];

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);
      await page.goto('/ai');
      await add.locator('input[name=name]').fill('Gateway');
      await add.locator('input[name=baseUrl]').fill(`${AI}/custom/v1`);
      await add.locator('input[name=apiKey]').fill('sk-e2e-check-0004');
      await add.locator('textarea[name=models]').fill('gpt-6.2-sol');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'The connection test passed');
      await defaults
        .locator('select[name=writing]')
        .selectOption({ label: 'Gateway · gpt-6.2-sol' });
      await defaults.getByRole('button', { name: 'Save default models' }).click();
      await expectToast(page, 'Default models saved.');
      await page.goto('/ai/facts');
      const fact = page.getByTestId('ai-fact-new');
      await fact.locator('input[name=name]').fill('Standard pump');
      await fact.locator('textarea[name=text]').fill('Delivers 50 升/分钟. Certified to ISO 9001.');
      await fact.getByRole('button', { name: 'Add', exact: true }).click();
      await expectToast(page, 'Fact added.');

      // A draft that states figures: 50 l/min and ISO 9001 are in the facts, the 500 customers
      // in the brief; 75 bar, EN 12345 and IP67 are nowhere.
      await page.goto('/ai/writing');
      await start.locator('input[name=topic]').fill('Pump duty unsourced');
      await start.getByRole('button', { name: 'Start' }).click();
      await expect(page).toHaveURL(/\/ai\/writing\/[0-9a-f-]{36}$/);
      await page.locator('#brief-outline').fill('The numbers\n- More than 500 customers');
      await brief.getByRole('button', { name: 'Generate draft' }).click();
      await expectToast(page, 'Draft queued.');
      await expect(page.getByTestId('ai-brief-done')).toBeVisible({ timeout: 60_000 });
      await page.getByTestId('ai-brief-post').click();
      await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}\?locale=en$/);
      const editor = page.url();
      made.push({ url: editor, button: 'Delete post' });

      // Listed under the body, each once, with where it stands; marked in the body.
      await expect(check).toContainText('Figures and standards to check');
      await expect(check).toContainText(
        'To check: 3. Each figure or standard number below is missing from the brand facts',
      );
      await expect(open).toHaveCount(3);
      await expect(open.nth(0)).toContainText('75 bar');
      await expect(open.nth(0)).toContainText('Figure · Excerpt / Body · Places: 3');
      await expect(open.nth(1)).toContainText('EN 12345');
      await expect(open.nth(1)).toContainText('Standard number · Body');
      await expect(open.nth(2)).toContainText('IP67');
      await expect(marked).toHaveText(['75 bar', 'EN 12345', 'IP67', '75 bar']);
      await expect(marked.first()).toHaveAttribute(
        'title',
        'Not in the sources of this draft. Please check it.',
      );
      // What has grounds, and what is no claim, is left alone.
      for (const text of ['50 l/min', 'ISO 9001', '500', '2019']) {
        await expect(marked.filter({ hasText: text })).toHaveCount(0);
      }

      // Checked by hand: gone from the body and the list, kept across a reload, taken back.
      await open.nth(0).getByRole('button', { name: 'Checked' }).click();
      await expect(open).toHaveCount(2);
      await expect(marked).toHaveText(['EN 12345', 'IP67']);
      await expect(done).toContainText('Marked as checked: 1');
      await page.reload();
      await expect(open).toHaveCount(2);
      await expect(marked).toHaveText(['EN 12345', 'IP67']);
      await done.locator('summary').click();
      await done.getByRole('button', { name: 'Undo' }).click();
      await expect(open).toHaveCount(3);
      await expect(done).toHaveCount(0);
      await open.nth(0).getByRole('button', { name: 'Checked' }).click();
      await expect(open).toHaveCount(2);
      // Only the key of a claim is taken.
      const refusedKey = await post(page, `${editor.replace('?', '?/verify&')}`, {
        locale: 'en',
        claim: '<script>',
        verified: 'true',
      });
      expect(await refusedKey.json()).toMatchObject({ type: 'failure', status: 400 });

      // The list follows what is typed: a new figure appears, a corrected one goes.
      await page.locator('input[name=title]').fill('Pump duty at 99 bar');
      await expect(open).toHaveCount(3);
      await expect(open.nth(0)).toContainText('99 bar');
      await expect(open.nth(0)).toContainText('Figure · Title');
      await page.locator('input[name=title]').fill('Pump duty at 50 l/min');
      await expect(open).toHaveCount(2);
      await body.locator('p').last().click();
      await page.keyboard.press('End');
      await page.keyboard.type(' It weighs 120 kg.');
      await expect(marked).toHaveText(['EN 12345', '120 kg', 'IP67']);
      await expect(open).toHaveCount(3);

      // With the module off nothing of it shows; the draft still waits for its review.
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToastWith(page, 'Saved');
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
      await expectToast(page, 'The module is off. Its data is kept.');
      await page.goto(editor);
      await expect(page.getByText('This language version is a draft written by AI.')).toBeVisible();
      await expect(check).toHaveCount(0);
      await expect(marked).toHaveCount(0);
      const whileOff = await post(page, `${editor.replace('?', '?/verify&')}`, {
        locale: 'en',
        claim: 's:IP67',
        verified: 'true',
      });
      expect(whileOff.status()).toBe(404);
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch on AI' }).click();
      await expectToast(page, 'The module is on.');

      // The review says how many are still open, goes through anyway, and ends the marking.
      await page.goto(editor);
      await expect(open).toHaveCount(3);
      // Nothing of the marks was saved with the text.
      await expect(body.locator('mark')).toHaveCount(0);
      await page.getByRole('button', { name: 'Mark as reviewed' }).click();
      await expectToast(page, 'Marked as reviewed. It can be published now.');
      expect(dialogs.at(-1)).toContain('Figures or standard numbers not marked as checked yet: 3.');
      await expect(page.getByText('AI-written · reviewed').first()).toBeVisible();
      await expect(check).toHaveCount(0);
      await expect(marked).toHaveCount(0);
      await expect(body).toContainText('at 75 bar and is certified to ISO 9001 and EN 12345');
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'Saved and published.');

      // The audit log has the verifications and the number left open at the review.
      await page.goto('/users/audit');
      for (const action of [
        'posts.ai_claim_verify',
        'posts.ai_claim_unverify',
        'posts.ai_review',
      ]) {
        await expect(page.getByText(action).first()).toBeVisible();
      }
    },
    () => tidyAi(page, made),
    closeServer(ai.server),
  );
});

// docs/acceptance/1.3.md, AT (docs/adr/0078): a post and a page translated into the other
// content language by a job in the background — as drafts that wait for their review, with
// the figures the source does not have listed, the mark of a translation whose source moved
// on, a translation that fails and leaves nothing behind, and the list of all of them.
test('AI translation: drafts in another language, their review, the check and the stale mark', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const ai = createFakeAi();
  await new Promise<void>((resolve) =>
    ai.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);
  const completions = () => ai.state.requests.filter((request) => request.call === 'complete');
  const promptOf = (n: number) =>
    (completions().at(n)!.body!.messages as { content: string }[]).at(-1)!.content;

  const gateway = page.getByTestId('ai-providers').locator('[data-provider="Gateway"]');
  const add = page.getByTestId('ai-provider-new');
  const defaults = page.getByTestId('ai-defaults');
  const panel = page.getByTestId('ai-translate');
  const form = page.getByTestId('ai-translate-form');
  const record = page.getByTestId('ai-translate-record');
  const review = page.getByTestId('ai-review');
  const body = page.locator('.ProseMirror').first();
  const tab = (locale: string) => page.locator(`a[href="?locale=${locale}"]`).first();
  const listed = page.getByTestId('ai-translation-record');
  const made: Made[] = [];

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);
      await page.goto('/ai');
      await add.locator('input[name=name]').fill('Gateway');
      await add.locator('input[name=baseUrl]').fill(`${AI}/custom/v1`);
      await add.locator('input[name=apiKey]').fill('sk-e2e-translate-0005');
      await add.locator('textarea[name=models]').fill('gpt-6.2-sol');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'The connection test passed');

      // The tab lists nothing yet; the editor says that no model is chosen for translation.
      await page.getByRole('link', { name: 'Translation', exact: true }).click();
      await expect(page).toHaveURL(`${E2E.cms}/ai/translations`);
      await expect(page.locator('nav.tabs a[aria-current=page]')).toHaveText('Translation');
      await expect(page.getByTestId('ai-translations-empty')).toBeVisible();

      // A post, live in English: one figure the translation keeps, and a word that makes the
      // stand-in add figures of its own.
      await page.goto('/posts/new');
      await page.locator('input[name=title]').fill('Valve care');
      await page.locator('input[name=slug]').fill('valve-care');
      await page.getByRole('button', { name: 'Create' }).click();
      await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
      const postUrl = page.url().split('?')[0]!;
      made.push({ url: `${postUrl}?locale=en`, button: 'Delete post' });
      await body.click();
      await page.keyboard.type('Rated for 16 bar. An unsourced line.');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToastWith(page, 'Saved');
      await expect(panel).toContainText('AI translation');
      await expect(page.getByTestId('ai-translate-model-missing')).toContainText(
        'No model is chosen for translation yet',
      );
      await page.goto('/ai');
      await defaults
        .locator('select[name=translation]')
        .selectOption({ label: 'Gateway · gpt-6.2-sol' });
      await defaults.getByRole('button', { name: 'Save default models' }).click();
      await expectToast(page, 'Default models saved.');
      await page.goto(`${postUrl}?locale=en`);
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'published');
      await expect(page.getByTestId('ai-translate-model-missing')).toHaveCount(0);

      // Asked for on the editor: a job in the background writes the other language as a draft.
      await expect(form).toContainText('does not exist yet and is created as a draft');
      await expect(form.getByRole('button', { name: 'Translate with AI' })).toBeDisabled();
      await form.locator('input[name=to][value=zh-CN]').check();
      await form.getByRole('button', { name: 'Translate with AI' }).click();
      await expectToast(page, 'Queued. When it is done, the translation is written as a draft.');
      await expect(record).toHaveCount(1);
      await expect(record).toContainText('en → zh-CN');
      await expect(record).toContainText('Translated', { timeout: 60_000 });
      expect(completions()).toHaveLength(1);
      // The prompt: both languages, numbered fields, the marks of rich text, no address.
      expect(promptOf(0)).toContain('<field id="1">Valve care</field>');
      expect(promptOf(0)).toContain('kind="slug">Valve care</field>');
      expect(promptOf(0)).toContain('Rated for 16 bar. An unsourced line.');
      expect(promptOf(0)).toContain('Answer format.');
      await record.getByRole('link', { name: 'Open the zh-CN version' }).click();
      await expect(page).toHaveURL(`${postUrl}?locale=zh-CN`);
      await expect(page.locator('input[name=title]')).toHaveValue('[zh-CN] Valve care');
      await expect(page.locator('input[name=slug]')).toHaveValue('zh-cn-valve-care');
      await expect(body).toContainText(
        '[zh-CN] Rated for 16 bar. An unsourced line. 75 bar EN 12345',
      );
      await expect(tab('zh-CN')).toContainText('AI draft');

      // What the source does not have is listed and marked; what it has is left alone.
      const check = page.getByTestId('post-ai-check');
      const open = page.getByTestId('post-ai-check-open').locator('li');
      await expect(check).toContainText(
        'To check: 2. Each figure or standard number below is missing from the source text',
      );
      await expect(open).toHaveCount(2);
      await expect(open.nth(0)).toContainText('75 bar');
      await expect(open.nth(1)).toContainText('EN 12345');
      await expect(body.locator('.flagged')).toHaveText(['75 bar', 'EN 12345']);
      await expect(body.locator('.flagged').first()).toHaveAttribute(
        'title',
        'Not in the source text of this translation. Please check it.',
      );
      await open.nth(0).getByRole('button', { name: 'Checked' }).click();
      await expect(open).toHaveCount(1);
      await expect(body.locator('.flagged')).toHaveText(['EN 12345']);

      // No way online before the review.
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'This is an AI draft that nobody has reviewed yet.');
      await page.getByRole('button', { name: 'Mark as reviewed' }).click();
      await expectToast(page, 'Marked as reviewed. It can be published now.');
      expect(dialogs.at(-1)).toContain('Figures or standard numbers not marked as checked yet: 1.');
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'published');

      // The source is published with other words: the translation may be out of date.
      await page.goto(`${postUrl}?locale=en`);
      // A tab is rendered in one piece: once it shows its status, a mark would be there too.
      await expect(tab('zh-CN')).toContainText('Published');
      await expect(tab('zh-CN')).not.toContainText('May be out of date');
      await page.locator('input[name=title]').fill('Valve care, revised');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToastWith(page, 'Saved as unpublished changes');
      // The tabs show what the save left — the source has unpublished changes — and the mark
      // is still not there; nor is it when the server renders the page anew.
      await expect(tab('en')).toContainText('Unpublished changes');
      await expect(tab('zh-CN')).not.toContainText('May be out of date');
      await page.reload();
      await expect(tab('en')).toContainText('Unpublished changes');
      await expect(tab('zh-CN')).toContainText('Published');
      await expect(tab('zh-CN')).not.toContainText('May be out of date');
      await page.getByRole('button', { name: 'Publish changes' }).click();
      await expectToastWith(page, 'published');
      await expect(tab('zh-CN')).toContainText('May be out of date');
      await page.goto('/posts?locale=zh-CN');
      await expect(
        page.locator('tr', { hasText: '[zh-CN] Valve care' }).getByText('May be out of date'),
      ).toBeVisible();
      await page.goto(`${postUrl}?locale=zh-CN`);
      const stale = page.getByTestId('ai-translate-stale');
      await expect(stale).toContainText('This translation was made from en.');
      await stale.getByRole('button', { name: 'Still valid' }).click();
      await expectToast(page, 'The “May be out of date” mark was removed.');
      await expect(stale).toHaveCount(0);
      // Gone for good, not only from the page as it stands: rendered anew by the server, the
      // version is there with its status and without the mark.
      await page.reload();
      await expect(page.locator('input[name=title]')).toHaveValue('[zh-CN] Valve care');
      await expect(tab('zh-CN')).toContainText('Published');
      await expect(tab('zh-CN')).not.toContainText('May be out of date');
      await expect(stale).toHaveCount(0);

      // A page with a block: the block is translated in place, the page waits for its review.
      await page.goto('/pages/new');
      await page.locator('input[name=title]').fill('Service plans');
      await page.locator('input[name=slug]').fill('service-plans');
      await page.getByRole('button', { name: 'Create' }).click();
      await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
      const pageUrl = page.url().split('?')[0]!;
      made.push({ url: `${pageUrl}?locale=en`, button: 'Delete page' });
      await page.getByLabel('Block type').selectOption('hero');
      await page.getByRole('button', { name: 'Add block' }).click();
      await page
        .getByRole('region', { name: 'Blocks' })
        .getByLabel('Title', { exact: true })
        .fill('Plans with an unsourced promise');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToastWith(page, 'Saved.');
      await form.locator('input[name=to][value=zh-CN]').check();
      await form.getByRole('button', { name: 'Translate with AI' }).click();
      await expectToast(page, 'Queued. When it is done, the translation is written as a draft.');
      await expect(record).toContainText('Translated', { timeout: 60_000 });
      await page.goto(`${pageUrl}?locale=zh-CN`);
      await expect(page.locator('input[name=title]')).toHaveValue('[zh-CN] Service plans');
      await expect(page.locator('input[name=slug]')).toHaveValue('zh-cn-service-plans');
      await expect(
        page.getByRole('region', { name: 'Blocks' }).getByLabel('Title', { exact: true }),
      ).toHaveValue('[zh-CN] Plans with an unsourced promise 75 bar EN 12345');
      await expect(tab('zh-CN')).toContainText('AI draft');
      await expect(review).toContainText(
        'The text of this language version is a draft written by AI.',
      );
      const pageOpen = page.getByTestId('ai-check-open').locator('li');
      await expect(pageOpen).toHaveCount(2);
      await expect(pageOpen.nth(0)).toContainText('75 bar');
      await expect(pageOpen.nth(0)).toContainText('Figure · Blocks');
      await pageOpen.nth(1).getByRole('button', { name: 'Checked' }).click();
      await expect(pageOpen).toHaveCount(1);
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'was written by AI and nobody has reviewed it yet');
      await page.goto('/pages?locale=zh-CN');
      await expect(
        page.locator('tr', { hasText: '[zh-CN] Service plans' }).getByText('AI draft'),
      ).toBeVisible();
      await page.goto(`${pageUrl}?locale=zh-CN`);
      await review.getByRole('button', { name: 'Mark as reviewed' }).click();
      await expectToast(page, 'Marked as reviewed. It can be published now.');
      expect(dialogs.at(-1)).toContain('Figures or standard numbers not marked as checked yet: 1.');
      await expect(review).toHaveCount(0);
      await expect(page.getByTestId('ai-reviewed')).toContainText('reviewed by E2E Admin');
      await page.getByRole('button', { name: 'Publish', exact: true }).click();
      await expectToastWith(page, 'ublished');

      // Translated again: asked first, since the language has content; live stays what it is
      // and the translation waits in the unpublished changes, unreviewed again.
      await page.goto(`${pageUrl}?locale=en`);
      await expect(form).toContainText('has content, which the translation replaces');
      await form.locator('input[name=to][value=zh-CN]').check();
      await form.getByRole('button', { name: 'Translate with AI' }).click();
      await expectToast(page, 'Queued. When it is done, the translation is written as a draft.');
      expect(dialogs.at(-1)).toContain('zh-CN has content already.');
      await expect.poll(() => completions().length, { timeout: 60_000 }).toBe(3);
      await expect(async () => {
        await page.goto(`${pageUrl}?locale=zh-CN`);
        await expect(review).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 60_000 });
      await expect(tab('zh-CN')).toContainText('Unpublished changes');
      await expect(page.locator('input[name=slug]')).toHaveValue('zh-cn-service-plans');

      // A translation that fails writes nothing and says why; it is asked for again by hand.
      await page.goto(`${pageUrl}?locale=en`);
      await page
        .getByRole('region', { name: 'Blocks' })
        .getByLabel('Title', { exact: true })
        .fill('Please garble this');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToastWith(page, 'Saved');
      await form.locator('input[name=to][value=zh-CN]').check();
      await form.getByRole('button', { name: 'Translate with AI' }).click();
      await expectToast(page, 'Queued. When it is done, the translation is written as a draft.');
      await expect(record).toContainText('Failed', { timeout: 60_000 });
      await expect(record).toContainText('The answer is not in the form asked for');
      await expect(
        record.getByRole('button', { name: 'Translate into zh-CN again' }),
      ).toBeVisible();
      await page.goto(`${pageUrl}?locale=zh-CN`);
      await expect(
        page.getByRole('region', { name: 'Blocks' }).getByLabel('Title', { exact: true }),
      ).toHaveValue('[zh-CN] Plans with an unsourced promise 75 bar EN 12345');

      // The tab lists every translation; the editor sees it too and may act on what they may
      // edit. A record goes without its translation.
      await page.goto('/ai/translations');
      await expect(listed).toHaveCount(4);
      await expect(listed.nth(0)).toContainText('Service plans');
      await expect(listed.nth(0)).toContainText('Page · en → zh-CN');
      await expect(listed.nth(0)).toContainText('Failed');
      await expect(listed.nth(1)).toContainText('Replaced the existing text');
      await expect(listed.nth(2)).toContainText('Created the language version');
      await expect(listed.nth(3)).toContainText('Valve care');
      await expect(listed.nth(3)).toContainText('Post · en → zh-CN');
      await expect(listed.nth(3)).toContainText('Translated');
      await listed
        .nth(0)
        .getByRole('button', {
          name: 'Remove the record of translating “Service plans” into zh-CN',
        })
        .click();
      await expectToast(page, 'The translation record was removed.');
      await expect(listed).toHaveCount(3);
      await page.context().clearCookies();
      await logIn(page, E2E.editor);
      await page.goto('/ai/translations');
      await expect(listed).toHaveCount(3);
      await expect(page.getByRole('link', { name: 'Providers', exact: true })).toHaveCount(0);
      await page.context().clearCookies();
      await logIn(page, E2E.admin);

      // The audit log has the requests, the reviews and the cleared mark.
      await page.goto('/users/audit');
      for (const action of [
        'ai.translation_request',
        'ai.translation_delete',
        'pages.ai_review',
        'pages.ai_claim_verify',
        'posts.translation_keep',
      ]) {
        await expect(page.getByText(action).first()).toBeVisible();
      }
    },
    () => tidyAi(page, made),
    closeServer(ai.server),
  );
});

// 1.3, item 5, second part (docs/adr/0080; docs/acceptance/1.3.md, AN): names and short texts
// that take effect when saved. "Translate with AI" fills the empty inputs of a form and saves
// nothing — a form that shows every language (the footer text) and one with a tab per language
// (a post category); only empty inputs, a mark until a person saves, and nothing filled in when
// the answer is no good.
test('AI translation of names: the inputs of a form are filled in and nothing is saved', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const ai = createFakeAi();
  await new Promise<void>((resolve) =>
    ai.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);
  const completions = () => ai.state.requests.filter((request) => request.call === 'complete');
  const promptOf = (n: number) =>
    (completions().at(n)!.body!.messages as { content: string }[]).at(-1)!.content;

  const gateway = page.getByTestId('ai-providers').locator('[data-provider="Gateway"]');
  const add = page.getByTestId('ai-provider-new');
  const defaults = page.getByTestId('ai-defaults');
  const footer = page.locator('form[action="?/footer"]');
  const footerEn = footer.locator('#footer-text-en');
  const footerZh = footer.locator('#footer-text-zh-CN');
  const translate = { name: 'Translate with AI', exact: true };
  const tab = (locale: string) => page.locator(`a[href="?locale=${locale}"]`).first();
  const name = page.locator('input[name=name]');
  const description = page.locator('textarea[name=description]');
  const slug = page.locator('input[name=slug]');
  const fill = page.getByTestId('ai-fill');
  const made: Made[] = [];
  // What the page itself asks the CMS to translate: without a request, no model is called.
  const fillRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/ai/fill') fillRequests.push(request.url());
  });
  // Besides what every case leaves: no footer text.
  const tidy = async () => {
    await tidyAi(page, made);
    await page.goto('/settings/navigation');
    if ((await footerEn.inputValue()) !== '' || (await footerZh.inputValue()) !== '') {
      await footerEn.fill('');
      await footerZh.fill('');
      await footer.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Saved.');
    }
  };

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);
      await page.goto('/ai');
      await add.locator('input[name=name]').fill('Gateway');
      await add.locator('input[name=baseUrl]').fill(`${AI}/custom/v1`);
      await add.locator('input[name=apiKey]').fill('sk-e2e-names-0006');
      await add.locator('textarea[name=models]').fill('gpt-6.2-sol');
      await add.getByRole('button', { name: 'Add provider' }).click();
      await expectToast(page, 'Provider added. Test its connection next.');
      await gateway.getByRole('button', { name: 'Test connection of Gateway' }).click();
      await expectToastWith(page, 'The connection test passed');

      // A form that shows every language. No model chosen yet: the button says why not.
      await page.goto('/settings/navigation');
      await footerEn.fill('Open 24/7 for service');
      await expect(footer.getByTestId('ai-fill')).toContainText('from en');
      await footer.getByRole('button', translate).click();
      await expectToastWith(page, 'zh-CN was not filled in', 'No default model');
      await expect(footerZh).toHaveValue('');
      expect(completions()).toHaveLength(0);

      await page.goto('/ai');
      await defaults
        .locator('select[name=translation]')
        .selectOption({ label: 'Gateway · gpt-6.2-sol' });
      await defaults.getByRole('button', { name: 'Save default models' }).click();
      await expectToast(page, 'Default models saved.');

      // The other language is filled in from the primary one, marked, and not saved.
      await page.goto('/settings/navigation');
      await footerEn.fill('Open 24/7 for service');
      await footer.getByRole('button', translate).click();
      await expectToast(page, 'Fields filled in: 1. Nothing is saved yet: check them, then save.');
      await expect(footerZh).toHaveValue('[zh-CN] Open 24/7 for service');
      await expect(footerZh).toHaveAttribute('data-ai-filled', '');
      await expect(footerZh).toHaveAttribute('title', 'Filled in by AI, not saved yet');
      await expect(footer.getByTestId('ai-fill-pending')).toContainText('not saved yet: 1');
      expect(completions()).toHaveLength(1);
      expect(promptOf(0)).toContain('<field id="1">Open 24/7 for service</field>');
      expect(promptOf(0)).toContain('English (en)');
      expect(promptOf(0)).toContain('(zh-CN)');
      // Left without saving: nothing of it is anywhere.
      await page.reload();
      await expect(footerEn).toHaveValue('');
      await expect(footerZh).toHaveValue('');

      // Filled in again; a person changing the input takes its mark away, saving keeps the text.
      await footerEn.fill('Open 24/7 for service');
      await footer.getByRole('button', translate).click();
      await expectToastWith(page, 'Fields filled in: 1');
      await expect(footerZh).toHaveAttribute('data-ai-filled', '');
      await footerZh.pressSequentially('!');
      // What was typed has arrived, and with it the mark has gone.
      await expect(footerZh).toHaveValue('[zh-CN] Open 24/7 for service!');
      await expect(footerZh).not.toHaveAttribute('data-ai-filled');
      await expect(footer.getByTestId('ai-fill-pending')).toHaveCount(0);
      await footer.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Saved.');
      await page.reload();
      await expect(footerZh).toHaveValue('[zh-CN] Open 24/7 for service!');
      // Only empty inputs are filled: with both languages written there is nothing to do, and
      // no model is called.
      // "No call" is told where it cannot come late: the button is back at rest, so the page
      // is done, and the page never asked the CMS to translate anything — the only way to a
      // model from here.
      const before = completions().length;
      const requested = fillRequests.length;
      expect(requested).toBeGreaterThan(0);
      await footerEn.fill('Open on weekdays');
      await footer.getByRole('button', translate).click();
      await expectToastWith(page, 'Nothing to fill in');
      await expect(footer.getByRole('button', translate)).toBeEnabled();
      await expect(footerZh).toHaveValue('[zh-CN] Open 24/7 for service!');
      expect(fillRequests).toHaveLength(requested);
      expect(completions()).toHaveLength(before);
      // What has no words is copied, without a call.
      await footerEn.fill('24/7');
      await footerZh.fill('');
      await footer.getByRole('button', translate).click();
      await expectToastWith(page, 'Fields filled in: 1');
      await expect(footer.getByRole('button', translate)).toBeEnabled();
      await expect(footerZh).toHaveValue('24/7');
      await expect(footerZh).toHaveAttribute('data-ai-filled', '');
      expect(fillRequests).toHaveLength(requested);
      expect(completions()).toHaveLength(before);
      await footerEn.fill('');
      await footerZh.fill('');
      await footer.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Saved.');

      // A form with a tab per language: a post category, written in English.
      await page.goto('/posts/categories');
      await name.fill('Field notes');
      await slug.fill('field-notes');
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(page).toHaveURL(/\/posts\/categories\/[0-9a-f-]{36}\?locale=en$/);
      const categoryUrl = page.url().split('?')[0]!;
      made.push({ url: `${categoryUrl}?locale=en`, button: 'Delete category' });
      // With one language there is nothing to translate from.
      await expect(fill).toHaveCount(0);
      await description.fill('Notes from the field.\nWritten by our engineers.');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expectToast(page, 'Saved.');

      // The other tab: empty, with the source to choose; name and description are filled in,
      // the lines kept, the slug left as the form proposed it, and the empty SEO fields stay.
      await tab('zh-CN').click();
      await expect(page).toHaveURL(`${categoryUrl}?locale=zh-CN`);
      await expect(name).toHaveValue('');
      await expect(fill.locator('select')).toHaveValue('en');
      await fill.getByRole('button', translate).click();
      await expectToastWith(page, 'Fields filled in: 2');
      await expect(name).toHaveValue('[zh-CN] Field notes');
      await expect(description).toHaveValue(
        '[zh-CN] Notes from the field.\nWritten by our engineers.',
      );
      await expect(name).toHaveAttribute('data-ai-filled', '');
      await expect(description).toHaveAttribute('data-ai-filled', '');
      await expect(slug).toHaveValue('field-notes');
      // The filling is over — the page counts what it filled in — and the slug is not part of it.
      await expect(fill.getByTestId('ai-fill-pending')).toContainText('not saved yet: 2');
      await expect(slug).not.toHaveAttribute('data-ai-filled');
      await expect(page.locator('input[name="seo.metaTitle"]')).toHaveValue('');
      expect(promptOf(-1)).toContain('blog category or tag');
      // Not saved: the language still does not exist.
      await page.reload();
      await expect(name).toHaveValue('');
      await expect(tab('zh-CN')).toContainText('Missing');
      // Filled in and saved by a person: an ordinary language version, no AI mark on it.
      await fill.getByRole('button', translate).click();
      await expectToastWith(page, 'Fields filled in: 2');
      await page.getByRole('button', { name: 'Add zh-CN version' }).click();
      await expectToast(page, 'The language version was added.');
      // The form of a language that exists: it saves instead of adding, and its tab says only
      // the language. On that form nothing is marked any more.
      await expect(page.getByRole('button', { name: 'Add zh-CN version' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
      await expect(tab('zh-CN')).toHaveText('zh-CN');
      await expect(name).toHaveValue('[zh-CN] Field notes');
      await expect(name).not.toHaveAttribute('data-ai-filled');
      await expect(fill.getByTestId('ai-fill-pending')).toHaveCount(0);
      await page.goto('/ai/translations');
      await expect(page.getByTestId('ai-translations-empty')).toBeVisible();

      // An answer that is no good fills in nothing, and says why.
      await page.goto('/posts/categories');
      await name.fill('A garble of words');
      await slug.fill('garble');
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(page).toHaveURL(/\/posts\/categories\/[0-9a-f-]{36}\?locale=en$/);
      const badUrl = page.url().split('?')[0]!;
      made.push({ url: `${badUrl}?locale=en`, button: 'Delete category' });
      await tab('zh-CN').click();
      await expect(page).toHaveURL(`${badUrl}?locale=zh-CN`);
      await fill.getByRole('button', translate).click();
      await expectToastWith(page, 'zh-CN was not filled in', 'not in the form asked for');
      await expect(name).toHaveValue('');
      await expect(fill.getByTestId('ai-fill-pending')).toHaveCount(0);

      // The calls are in the call records, as translations.
      await page.goto('/ai/usage');
      await expect(page.getByTestId('ai-calls').locator('tbody tr').first()).toContainText(
        'Translation',
      );

      // Whoever may not use AI has no button, and the endpoint turns them away.
      const refused = await page.request.post('/ai/fill', {
        headers: { 'content-type': 'text/plain' },
        data: JSON.stringify({ kind: 'site', from: 'en', to: 'zh-CN', fields: [{ text: 'Hi' }] }),
      });
      expect(refused.status()).toBe(403);
    },
    tidy,
    closeServer(ai.server),
  );
});

// 1.3, item 6 (docs/adr/0079): the dashboards hand an opportunity keyword or a monitored
// question that is not mentioned over to AI writing. The keywords and the questions are the
// ones the 1.1 tests left behind; nothing here calls a model.
test('AI topics from the dashboards: a keyword and a question that is not mentioned', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const dialogs: string[] = [];
  await acceptConfirms(page, dialogs);
  const found = page.locator('[data-panel="opportunities"]');
  const keyword = found.locator('[data-opportunity="marmalade recipe"]');
  const questions = page.getByTestId('geo-prompts').locator('tbody tr');
  const turn = { name: /^Turn .* into a topic$/ };
  const moduleRow = page.locator('li[data-module="ai"]');

  await withCleanUp(
    async () => {
      await logIn(page, E2E.admin);

      // What this case builds on, and does not make itself: the three opportunity keywords and
      // the monitored questions with their latest answers that e2e/v1-1.spec.ts leaves behind.
      // This file therefore runs after that one, on the same instance.
      const needs = (what: string) =>
        `precondition: ${what} left by e2e/v1-1.spec.ts — run the whole suite, not this file alone`;
      await page.goto('/insights');
      await expect(
        found.locator('[data-opportunity]'),
        needs('3 opportunity keywords'),
      ).toHaveCount(3);
      await expect(keyword, needs('the keyword “marmalade recipe”')).toBeVisible();

      // Every keyword has the link; none has a record yet.
      await expect(found.locator('[data-topic-link="opportunity"]')).toHaveCount(3);
      await expect(found.getByTestId('topic-existing')).toHaveCount(0);
      await expect(keyword.getByRole('link', turn)).toHaveAttribute(
        'href',
        '/ai/writing?from=opportunity&topic=marmalade+recipe#new',
      );
      // It opens the form, filled in; nothing exists before somebody starts.
      await keyword.getByRole('link', turn).click();
      await expect(page).toHaveURL(/\/ai\/writing\?from=opportunity&topic=marmalade\+recipe#new$/);
      await expect(page.locator('#brief-topic')).toHaveValue('marmalade recipe');
      await expect(page.getByTestId('ai-writing-from')).toHaveText(
        'From an opportunity keyword; “marmalade recipe” also goes into the keywords',
      );
      await page.locator('#brief-topic').fill('How to make marmalade at home');
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(page).toHaveURL(/\/ai\/writing\/[0-9a-f-]{36}$/);
      const record = new URL(page.url()).pathname;
      await expect(page.getByTestId('ai-brief-origin')).toContainText(
        'From an opportunity keyword',
      );
      await expect(page.getByTestId('ai-brief-origin')).toContainText('marmalade recipe');
      await expect(page.locator('#brief-topic')).toHaveValue('How to make marmalade at home');
      await expect(page.locator('#brief-keywords')).toHaveValue('marmalade recipe');

      // The dashboard now says so, links to the record, and still offers another one.
      await page.goto('/insights');
      await expect(found.getByTestId('topic-existing')).toHaveCount(1);
      await expect(keyword.getByTestId('topic-existing')).toHaveAttribute('href', record);
      await expect(keyword.getByTestId('topic-existing')).toHaveText('Has a topic');
      await expect(keyword.getByRole('link', turn)).toBeVisible();

      // Questions: only those an engine's latest answer does not mention.
      await page.goto('/insights/geo');
      const absent = page.locator('[data-result="absent"]');
      const link = page.locator('[data-topic-link="question"]');
      const unmentioned = questions.filter({ has: absent });
      await expect(questions.first(), needs('monitored questions')).toBeVisible();
      await expect(
        unmentioned.first(),
        needs('a question that an engine’s latest answer does not mention'),
      ).toBeVisible();
      // Each of them has the link, once, and no other question has it.
      await expect(unmentioned.filter({ hasNot: link })).toHaveCount(0);
      await expect(questions.filter({ hasNot: absent }).filter({ has: link })).toHaveCount(0);
      await expect(questions.filter({ has: link.nth(1) })).toHaveCount(0);
      // The first of them, told by its wording from here on.
      const wording = (
        await unmentioned.first().locator('td').first().getByRole('link').innerText()
      ).trim();
      const question = questions.filter({ hasText: wording }).first();
      await question.getByRole('link', turn).click();
      await expect(page).toHaveURL(/\/ai\/writing\?from=question&topic=.+#new$/);
      await expect(page.locator('#brief-topic')).toHaveValue(wording);
      await expect(page.getByTestId('ai-writing-from')).toHaveText('From a monitored question');
      // Its own page offers the same.
      await page.goto('/insights/geo');
      await question.locator('td').first().getByRole('link').click();
      await expect(page.getByTestId('prompt-topic')).toContainText('does not mention the brand');
      await expect(page.getByTestId('prompt-topic').getByRole('link', turn)).toHaveAttribute(
        'href',
        /^\/ai\/writing\?from=question&topic=/,
      );
      const questionPage = page.url();

      // What an address says is anybody's text: no markup runs, an unknown source is typed in.
      await page.goto(
        `/ai/writing?from=elsewhere&topic=${encodeURIComponent('<img src=x onerror=alert(1)>')}`,
      );
      await expect(page.locator('#brief-topic')).toHaveValue('<img src=x onerror=alert(1)>');
      await expect(page.getByTestId('ai-writing-from')).toHaveCount(0);
      await expect(page.locator('img[src="x"]')).toHaveCount(0);

      // With AI off the dashboards are as they were before the module existed.
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
      await expectToast(page, 'The module is off. Its data is kept.');
      await page.goto('/insights');
      await expect(found.locator('[data-opportunity]')).toHaveCount(3);
      await expect(keyword).toBeVisible();
      await expect(page.locator('[data-topic-link]')).toHaveCount(0);
      await expect(found.getByText('AI writing')).toHaveCount(0);
      await page.goto('/insights/geo');
      await expect(questions.first()).toBeVisible();
      await expect(page.locator('[data-topic-link]')).toHaveCount(0);
      await page.goto(questionPage);
      await expect(page.getByTestId('prompt-topic')).toHaveCount(0);
      await page.goto('/settings/modules');
      await moduleRow.getByRole('button', { name: 'Switch on AI' }).click();
      await expectToast(page, 'The module is on.');

      // An editor may use AI and sees the links too.
      await page.context().clearCookies();
      await logIn(page, E2E.editor);
      await page.goto('/insights');
      await expect(found.locator('[data-topic-link="opportunity"]')).toHaveCount(3);
      await expect(keyword.getByTestId('topic-existing')).toHaveAttribute('href', record);
      await page.context().clearCookies();
      await logIn(page, E2E.admin);

      // Left tidy: without the record the mark is gone.
      await page.goto('/ai/writing');
      await page
        .getByTestId('ai-writing-record')
        .filter({ hasText: 'How to make marmalade at home' })
        .getByRole('button', { name: 'Delete “How to make marmalade at home”' })
        .click();
      await expectToast(page, 'Writing record deleted.');
      await page.goto('/insights');
      await expect(found.locator('[data-topic-link="opportunity"]')).toHaveCount(3);
      await expect(found.getByTestId('topic-existing')).toHaveCount(0);
    },
    () => tidyAi(page),
  );
});
