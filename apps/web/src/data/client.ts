import { ApiClient, IndexedLocalStore } from '@weiban/client-core';
import { ClientLogEndpoints } from '@weiban/contracts';
import { isPreviewSite, previewFetch } from './preview-site.js';
import { runtimeLogs } from './runtime-logs.js';
import { requirePhoneBinding } from './phone-binding.js';
export const localStore = new IndexedLocalStore('weiban-app');
export const api = new ApiClient(localStore, isPreviewSite ? previewFetch : fetch, (owner) => {
  window.dispatchEvent(new CustomEvent('weiban:unauthenticated', { detail: owner }));
});
api.observeBindingRequired(requirePhoneBinding);
api.observeOwner((owner) => runtimeLogs.setOwner(owner));
api.observeFailures((event) => runtimeLogs.apiFailure(event));
runtimeLogs.configure(async (body, owner, keepalive) => {
  if (owner) await api.call(ClientLogEndpoints.report, { body, keepalive, networkOnly: true });
  else await api.call(ClientLogEndpoints.reportAnonymous, { body, keepalive, networkOnly: true });
});
runtimeLogs.setOwner(null);
