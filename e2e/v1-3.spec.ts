// The 1.3 release (docs/adr/0073): the ai module, on the same instance as the earlier spec
// files — a new instance of the blog preset, so `ai` is on from the start. Each later 1.3
// feature adds its tests here. The providers are the stand-in of e2e/fake-ai.ts and the
// monitoring engines the one of e2e/fake-engines.ts, behind one port; nothing leaves the
// machine and nothing is spent.
import { createServer } from 'node:http';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './config.ts';
import { acceptConfirms } from './confirm.ts';
import { createFakeAi } from './fake-ai.ts';
import { createFakeEngines } from './fake-engines.ts';
import { logIn } from './login.ts';
import { expectToast, expectToastWith } from './toast.ts';

test.describe.configure({ mode: 'serial' });

const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

const AI = `http://127.0.0.1:${E2E.turnstilePort}/ai`;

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
  const engineKey = async (apiKey: string) => {
    await page.goto('/insights/settings');
    if (!(await geoEngine.locator('input[name=apiKey]').isVisible())) {
      await geoEngine.locator('summary').click();
    }
    await geoEngine.locator('input[name=apiKey]').fill(apiKey);
    await geoEngine.getByRole('button', { name: 'Save OpenAI', exact: true }).click();
    await expectToastWith(page, 'Engine saved');
    await geoEngine.getByRole('button', { name: 'Test OpenAI', exact: true }).click();
    await expectToastWith(page, 'Test passed');
  };

  try {
    await logIn(page, E2E.admin);

    // The switch: off, the menu entry, the pages and the actions are gone, also for the admin.
    await page.goto('/settings/modules');
    await expect(moduleRow.getByText('On', { exact: true })).toBeVisible();
    await expect(page.locator('nav a[href="/ai"]').first()).toBeVisible();
    await moduleRow.getByRole('button', { name: 'Switch off AI' }).click();
    await expectToast(page, 'The module is off. Its data is kept.');
    await expect(page.locator('nav a[href="/ai"]')).toHaveCount(0);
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
    await page.locator('nav a[href="/ai"]').first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'AI' })).toBeVisible();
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
    await defaults.locator('select[name=writing]').selectOption({ label: 'Gateway · gpt-6.2-sol' });
    await defaults.locator('select[name=translation]').selectOption({ label: 'Gateway · mystery' });
    await defaults.getByRole('button', { name: 'Save default models' }).click();
    await expectToast(page, 'Default models saved.');
    await page.reload();
    await expect(defaults.locator('select[name=writing] option:checked')).toHaveText(
      'Gateway · gpt-6.2-sol',
    );
    await page.goto('/about');
    await expect(status).toContainText('1 providers');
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
    await expect(openai.getByRole('button', { name: 'Import key of OpenAI again' })).toHaveCount(0);
    await openai.getByRole('button', { name: 'Test connection of OpenAI' }).click();
    await expectToast(page, 'The connection test passed.');

    // The usage: a provider without a list of models is tested with one short message, which
    // is a call like any other — recorded with its tokens and estimated cost.
    await add.locator('input[name=name]').fill('No list');
    await add.locator('input[name=baseUrl]').fill(`${AI}/nolist/v1`);
    await add.locator('input[name=apiKey]').fill('sk-e2e-nolist-key-G7H8');
    await add.locator('textarea[name=models]').fill('gpt-6.2-sol');
    await add.getByRole('button', { name: 'Add provider' }).click();
    await expectToast(page, 'Provider added. Test its connection next.');
    await provider('No list').getByRole('button', { name: 'Test connection of No list' }).click();
    await expectToast(page, 'The connection test passed.');
    await page.getByRole('link', { name: 'Usage', exact: true }).click();
    await expect(page).toHaveURL(/\/ai\/usage$/);
    const calls = page.getByTestId('ai-calls');
    await expect(calls.locator('tbody tr')).toHaveCount(1);
    await expect(calls.locator('tbody tr')).toContainText('Connection test');
    await expect(calls.locator('tbody tr')).toContainText(E2E.admin.name);
    await expect(calls.locator('tbody tr')).toContainText('No list');
    await expect(calls.locator('tbody tr')).toContainText('1,000 / 200');
    // 1,000 × $2 + 200 × $10 per million tokens.
    await expect(calls.locator('tbody tr')).toContainText('US$0.004');
    await expect(calls.locator('[data-call-status="ok"]')).toBeVisible();
    await expect(page.getByTestId('ai-month-cost')).toContainText('No limit is set');

    // The monthly limit: what cannot be an amount is said at the field; at the limit the
    // next call is refused with a clear reason, and the system status says so.
    await page.locator('#aiLimit').fill('a lot');
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expect(page.locator('#aiLimit')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: 'Enter an amount' })).toBeVisible();
    await page.locator('#aiLimit').fill('0.01');
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expectToast(page, 'Monthly cost limit saved.');
    await expect(page.getByTestId('ai-month-cost')).toContainText('of the US$0.01 limit');
    // Two more short calls still fit under it; with them the month is past the limit.
    await page.goto('/ai');
    for (let n = 0; n < 2; n++) {
      await provider('No list').getByRole('button', { name: 'Test connection of No list' }).click();
      await expectToast(page, 'The connection test passed.');
    }
    const asked = ai.state.requests.length;
    await provider('No list').getByRole('button', { name: 'Test connection of No list' }).click();
    await expectToastWith(page, 'The AI cost limit of this month is reached');
    await expect(provider('No list').locator('[data-provider-state]')).toHaveText('Test failed');
    // Refused before anything was sent to the model.
    expect(ai.state.requests.slice(asked).filter((r) => r.call === 'complete')).toEqual([]);
    await page.goto('/ai/usage');
    await expect(page.getByTestId('ai-capped')).toBeVisible();
    await expect(page.getByTestId('ai-month-cost')).toContainText('US$0.0120 of the US$0.01 limit');
    await expect(calls.locator('tbody tr')).toHaveCount(4);
    await expect(calls.locator('tbody tr').first()).toContainText(
      'The AI cost limit of this month',
    );
    await expect(page.getByTestId('ai-models').locator('tbody tr')).toContainText('(1 failed)');
    await page.goto('/about');
    await expect(status).toContainText('3 providers');
    await expect(status).toContainText('US$0.01 limit');
    await expect(status).toContainText('The AI cost limit of this month is reached');
    await page.goto('/ai/usage');
    await page.locator('#aiLimit').fill('');
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expectToast(page, 'Monthly cost limit saved.');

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

    // Left tidy for later tests: no provider, no limit.
    await page.goto('/ai');
    for (const name of ['OpenAI', 'No list']) {
      await provider(name)
        .getByRole('button', { name: `Delete ${name}` })
        .click();
      await expectToast(page, 'Provider deleted.');
    }
    await expect(page.getByTestId('ai-providers-empty')).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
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
  await expect(group.getByRole('heading', { name: 'Certifications and standards' })).toBeVisible();
  await expect(group.getByTestId('ai-fact')).toContainText(
    'Certified to ISO 9001:2015 since 2016.',
  );
  await expect(add.locator('input[name=name]')).toHaveValue('');
  await expect(page.getByTestId('ai-facts-used')).toContainText('1 of 100 facts, 38 of 20,000');

  // Changing it keeps what was typed and shows the new text.
  const fact = group.getByTestId('ai-fact');
  await fact.locator('summary').click();
  await fact.locator('textarea[name=text]').fill('Certified to ISO 9001:2015 and ISO 14001:2015.');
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
  await terms.locator('textarea[name=terms]').fill('FlowMaster 3000\nflowmaster 3000\nAquaSeal');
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

  // Editors may use AI: their menu entry leads to the fact library, which they maintain; the
  // providers, the usage and the prompts stay closed to them.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await expect(page.locator('nav a[href="/ai"]')).toHaveCount(0);
  await page.locator('nav a[href="/ai/facts"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'AI' })).toBeVisible();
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
    expect((await post(page, `/ai/prompts?/${action}`, { key: 'outline' })).status(), action).toBe(
      403,
    );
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

  // Left tidy for later tests: no fact, no word, no style note.
  await fact.getByRole('button', { name: 'Delete “Quality system”' }).click();
  await expectToast(page, 'Fact deleted.');
  await expect(page.getByTestId('ai-facts-empty')).toBeVisible();
  await terms.locator('textarea[name=terms]').fill('');
  await terms.getByRole('button', { name: 'Save the list' }).click();
  await expectToast(page, 'Words saved.');
  await page.goto('/ai/prompts');
  await page.getByTestId('ai-prompt-options').locator('textarea[name=style]').fill('');
  await page
    .getByTestId('ai-prompt-options')
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  await expectToast(page, 'Prompt language and writing style saved.');
});
