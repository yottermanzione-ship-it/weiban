/** 真实模型表单 + 显式 API 夹具；不是生产费用联调。 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { App, ConfigProvider } from 'antd';
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/jetbrains-mono/wght.css';
import {
  AdminModelWrite,
  ModelAccessAdminEndpoints,
  ModelsDevLookupRequest,
  type Upstream,
  type AdminModel,
} from '@weiban/contracts';
import '../../../../docs/design/tokens.css';
import '../../src/app/weiban-os.css';
import { ModelWizard } from '../../src/features/model/models.js';
import { AppearanceProvider } from '../../src/app/appearance.js';
import { ImportModelsButton } from '../../src/features/model/import.js';
import { api } from '../../src/data/client.js';
import {
  buildLookupIndex,
  lookupModel,
} from '../../../server/src/modules/model-access/domain/models-dev.js';
const saved: unknown[] = [];
Object.assign(window, { serviceSaved: saved });
const params = new URLSearchParams(window.location.search);
const modelsDevEdit = params.has('models-dev-edit');
const modelsDevImport = params.has('models-dev-import');
if (modelsDevEdit || modelsDevImport) await import('@ant-design/v5-patch-for-react-19');
const routeName = 'openai/demo-4.1-P-D-Z:free';
const modelsDevIndex = buildLookupIndex({
  providers: { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google' },
  models: [
    {
      p: 'openai',
      id: 'demo-4.1',
      n: 'Demo',
      c: [1, 2, 0.25, 0.5],
      ctx: 128000,
      out: 8000,
      img: true,
    },
    {
      p: 'openai',
      id: 'sample-4.1',
      n: 'Sample',
      c: [1, 2, 0.25, 0.5],
      ctx: 128000,
      out: 8000,
      img: true,
    },
    {
      p: 'google',
      id: 'gemini-demo',
      n: 'Gemini Demo',
      c: [42, 84, 21, null],
      ctx: 128000,
      out: 8000,
      img: true,
    },
    {
      p: 'anthropic',
      id: 'claude-unrelated',
      n: 'Claude',
      c: [99, 198, null, null],
      ctx: 128000,
      out: 8000,
      img: true,
    },
  ],
});
Object.assign(api, {
  cached: async () => undefined,
  call: async (endpoint: unknown, options: { body?: unknown }) => {
    if (endpoint === ModelAccessAdminEndpoints.upsertModel) {
      const body = AdminModelWrite.parse(options.body);
      saved.push(body);
      return body;
    }
    if (
      endpoint === ModelAccessAdminEndpoints.lookupModelsDev &&
      (modelsDevEdit || modelsDevImport)
    ) {
      const { items } = ModelsDevLookupRequest.parse(options.body);
      return {
        fetchedAt: '2026-12-17T01:00:00.000Z',
        usdCnyRate: 7.2,
        items: items.map(({ name, vendor }) => ({
          name,
          match: lookupModel(modelsDevIndex, name, vendor, 7.2),
        })),
      };
    }
    return { items: [], fetchedAt: null, usdCnyRate: 7.2 };
  },
});
const upstream = {
  upstreamId: '019f7f00-0000-7000-8000-000000000131',
  name: modelsDevEdit || modelsDevImport ? 'Relay' : 'DeepSeek 联网搜索',
  kind: modelsDevEdit || modelsDevImport ? 'openai_compatible' : 'deepseek_search',
  baseUrl: 'https://search.example.test',
  status: 'active',
  enabled: true,
} as Upstream;
const legacy =
  params.has('legacy') || modelsDevEdit
    ? ({
        modelKey: modelsDevEdit ? 'openai/demo-relay' : 'deepseek/legacy-search',
        displayName: modelsDevEdit ? 'Demo Relay' : 'Legacy Search',
        vendorName: modelsDevEdit ? 'OpenAI' : 'DeepSeek',
        upstreamId: upstream.upstreamId,
        upstreamModelId: modelsDevEdit ? routeName : 'deepseek-search',
        enabled: true,
        capabilities: modelsDevEdit ? [] : ['web_search'],
        scenarios: modelsDevEdit ? ['chat'] : [],
        tags: [],
        defaultFor: [],
        sortOrder: 0,
        leaderboardRank: null,
        rates: modelsDevEdit
          ? { input: 3, output: 6, cache: 1 }
          : { input: 0, output: 0, cache: 0 },
        costRates: { input: 0, output: 0, cache: 0 },
        hasTimeBands: false,
        pointsPerReply: 0,
        updatedAt: '2026-10-22T10:00:00.000Z',
        billingBounds: {
          format: 'billing-bounds-v1',
          text: {
            contextTokens: 128000,
            maxOutputTokens: 8192,
            totalOutputIncludesReasoning: true,
            outputParameter: 'max_tokens',
            maxImages: 0,
          },
        },
      } as AdminModel)
    : null;
function Fixture() {
  const [result, setResult] = useState('');
  if (modelsDevImport)
    return (
      <ImportModelsButton loadModels={async () => []} upstreams={[upstream]} onDone={() => {}} />
    );
  return (
    <>
      <ModelWizard
        model={legacy}
        existingKeys={[]}
        upstreams={[upstream]}
        onClose={() => {}}
        onSaved={() => setResult(JSON.stringify(saved.at(-1)))}
      />
      <output aria-label="保存数据" style={{ position: 'fixed', top: 0, left: 0, maxWidth: 400 }}>
        {result}
      </output>
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    {modelsDevEdit || modelsDevImport ? (
      <AppearanceProvider>
        <App className="admin-app">
          <Fixture />
        </App>
      </AppearanceProvider>
    ) : (
      <ConfigProvider>
        <App>
          <Fixture />
        </App>
      </ConfigProvider>
    )}
  </MemoryRouter>,
);
