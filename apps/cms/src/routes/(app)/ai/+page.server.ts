import { error, fail } from '@sveltejs/kit';
import { AI_LIMITS, AI_MODEL_PRICES, ANTHROPIC_BASE_URL } from '#lib/ai.ts';
import { field, requirePermission, secretField } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { checkedTransport } from '#lib/server/modules/ai/adapters.ts';
import { aiPing } from '#lib/server/modules/ai/calls.ts';
import {
  aiImportable,
  AiSettingsError,
  importAiProvider,
  listAiProviders,
  readAiDefaults,
  reimportAiProvider,
  removeAiProvider,
  saveAiDefaults,
  saveAiProvider,
  testAiProvider,
  type AiModelInput,
  type AiServices,
} from '#lib/server/modules/ai/providers.ts';
import { AI_MANAGE } from '#lib/server/modules/ai/settings.ts';
import { INSIGHTS_MANAGE } from '#lib/server/modules/insights/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { m } from '#lib/paraglide/messages.js';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { aiEndpointOverride, encryptionKey, getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// The providers of AI writing and translation (chapter 14, "AI 供应商"; docs/adr/0074): admins
// only, and only while the module is on (404 otherwise). Nothing the page loads holds a key.
export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, AI_MANAGE);
  const db = getDatabase();
  return {
    providers: await listAiProviders(db),
    defaults: await readAiDefaults(db),
    // Only while citation monitoring's module is on can its engines be brought over, and only
    // by who may manage its settings too: the keys are theirs (docs/adr/0081, D3).
    importable: can(user, INSIGHTS_MANAGE)
      ? await aiImportable(db, !user.inactiveModules?.has('insights'))
      : [],
    limits: { providers: AI_LIMITS.providers, models: AI_LIMITS.models },
    knownModels: Object.keys(AI_MODEL_PRICES),
    anthropicBaseUrl: ANTHROPIC_BASE_URL,
  };
};

const services = (): AiServices => ({
  encryptionKey: encryptionKey(),
  transport: checkedTransport(aiEndpointOverride()),
  localPrefix: aiEndpointOverride(),
});

/** A provider answered the connection test with a refusal, on its way to the page. */
class TestFailed extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Runs one of the actions; a refusal becomes a message of the page. */
async function act<T>(
  event: RequestEvent,
  saved: string,
  run: (actor: Actor, insightsActive: boolean) => Promise<T>,
) {
  // Before anything of the request is looked at: who may.
  const user = requirePermission(event.locals, AI_MANAGE);
  try {
    const result = await run(
      { id: user.id, ip: clientIp(event) },
      !user.inactiveModules?.has('insights'),
    );
    return { saved, ...(result as object) };
  } catch (error) {
    if (error instanceof TestFailed) {
      return fail(400, { failed: 'ai', error: `ai_call_${error.code}` });
    }
    if (!(error instanceof AiSettingsError)) throw error;
    return fail(error.code === 'changed_meanwhile' ? 409 : 400, {
      failed: 'ai',
      error: `ai_${error.code}`,
    });
  }
}

/** Bringing an engine's key over takes the permission to manage the dashboards as well. */
function requireEngines(event: RequestEvent): void {
  const user = requirePermission(event.locals, AI_MANAGE);
  if (!can(user, INSIGHTS_MANAGE)) error(403, m.forbidden());
}

/** One model per line: its name, then optionally the input and the output price. */
function modelLines(value: string): AiModelInput[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.split(/[,，]/).map((part) => part.trim()))
    .filter(([id]) => id)
    .map(([id = '', input = '', output = '']) => ({ id, input, output }));
}

async function test(id: string, actor: Actor) {
  const db = getDatabase();
  const result = await testAiProvider(db, id, services(), (provider) =>
    aiPing(db, services(), provider, actor.id),
  );
  if (!result.ok) throw new TestFailed(result.error);
  return result;
}

export const actions: Actions = {
  save: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    const id = field(form, 'id');
    return act(event, id === '' ? 'ai-provider-created' : 'ai-provider', async (actor) => {
      const result = await saveAiProvider(
        getDatabase(),
        {
          id,
          name: field(form, 'name'),
          kind: field(form, 'kind'),
          baseUrl: field(form, 'baseUrl'),
          apiKey: secretField(form, 'apiKey'),
          models: modelLines(field(form, 'models')),
        },
        actor,
        services(),
      );
      return { defaultsDropped: result.defaultsDropped.length > 0 };
    });
  },
  remove: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    return act(event, 'ai-provider-removed', async (actor) => {
      await removeAiProvider(getDatabase(), field(form, 'id'), actor);
    });
  },
  test: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    return act(event, 'ai-test', async (actor) => {
      const result = await test(field(form, 'id'), actor);
      return result.unlisted.length > 0 ? { saved: 'ai-test-unlisted' } : {};
    });
  },
  defaults: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    return act(event, 'ai-defaults', async (actor) => {
      await saveAiDefaults(
        getDatabase(),
        { writing: field(form, 'writing'), translation: field(form, 'translation') },
        actor,
      );
    });
  },
  // "从引用监测带入": the key is copied, then tested right away.
  import: async (event) => {
    requireEngines(event);
    const form = await event.request.formData();
    return act(event, 'ai-imported', async (actor, insightsActive) => {
      const { id } = await importAiProvider(
        getDatabase(),
        field(form, 'engine'),
        insightsActive,
        actor,
        services(),
      );
      await test(id, actor);
    });
  },
  reimport: async (event) => {
    requireEngines(event);
    const form = await event.request.formData();
    return act(event, 'ai-reimported', async (actor, insightsActive) => {
      const id = field(form, 'id');
      await reimportAiProvider(getDatabase(), id, insightsActive, actor, services());
      await test(id, actor);
    });
  },
};
