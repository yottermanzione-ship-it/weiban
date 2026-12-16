import { z } from 'zod';
import {
  ApiFailure,
  cancelledFailure,
  responseFailure,
  transportFailure,
} from '@weiban/client-core';
import {
  API_PREFIX,
  ApiError,
  ImporterEndpoints,
  AuthResponse,
  MediaObject,
  ImportJob,
  type UserMediaPurpose,
} from '@weiban/contracts';
import { api, localStore } from './client.js';
export { prepareImage } from './picked-image.js';

/*
 * 聊天图片 / 语音上传。ApiClient 的上传不支持进度和额外表单字段（语音要带 durationMs），
 * 这里用 XMLHttpRequest 直接调 POST /media（契约 MediaEndpoints.upload），响应仍按契约解析。
 */

export async function uploadMedia(
  purpose: z.infer<typeof UserMediaPurpose>,
  file: Blob,
  options: { durationMs?: number; onProgress?(percent: number): void; signal?: AbortSignal } = {},
): Promise<MediaObject> {
  if (options.signal?.aborted) throw cancelledFailure(false);
  const auth = AuthResponse.safeParse(await localStore.get('session'));
  if (!auth.success) throw new ApiFailure('unauthenticated', '请先登录', 401);
  const owner = { userId: auth.data.user.userId, sessionId: auth.data.session.sessionId };
  if (!api.owns(owner)) throw new ApiFailure('session_changed', '登录状态已改变', 0);
  if (options.signal?.aborted) throw cancelledFailure(false);
  const form = new FormData();
  form.set('file', file, purpose);
  if (options.durationMs !== undefined)
    form.set('durationMs', String(Math.round(options.durationMs)));
  return new Promise<MediaObject>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_PREFIX}/media?purpose=${encodeURIComponent(purpose)}`);
    xhr.setRequestHeader('Authorization', `Bearer ${auth.data.session.token}`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = 60_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onProgress)
        options.onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    };
    const abort = () => xhr.abort();
    const finish = () => options.signal?.removeEventListener('abort', abort);
    const fail = (failure: ApiFailure) => {
      finish();
      reject(api.owns(owner) ? failure : new ApiFailure('session_changed', '登录状态已改变', 0));
    };
    xhr.onload = () => {
      finish();
      if (!api.owns(owner)) {
        reject(new ApiFailure('session_changed', '登录状态已改变', 0));
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(xhr.responseText);
      } catch {
        reject(responseFailure(xhr.status, xhr.status < 400 || xhr.status >= 500));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const parsed = MediaObject.safeParse(raw);
        if (parsed.success) {
          options.onProgress?.(100);
          resolve(parsed.data);
        } else reject(responseFailure(xhr.status, true));
        return;
      }
      const error = ApiError.safeParse(raw);
      if (xhr.status === 401 && error.success && error.data.error.code === 'unauthenticated')
        void api.forgetIf(owner).catch(() => {});
      reject(
        new ApiFailure(
          error.success ? error.data.error.code : 'unsupported',
          error.success ? error.data.error.message : '上传失败，请稍后重试',
          xhr.status,
          error.success ? error.data.error.details : undefined,
          xhr.status >= 500,
        ),
      );
    };
    xhr.onerror = () => fail(transportFailure({ name: 'NetworkError' }));
    xhr.ontimeout = () => fail(transportFailure(undefined, { timedOut: true }));
    xhr.onabort = () => fail(cancelledFailure(true));
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(form);
    } catch (error) {
      fail(transportFailure(error, { sent: false }));
    }
  });
}

/** 导入任务上传一份 .txt / .csv 或一张截图（契约 ImporterEndpoints.uploadFile，multipart 字段 file，保留原文件名）。 */
export async function uploadImportFile(jobId: string, file: File): Promise<ImportJob> {
  return api.call(ImporterEndpoints.uploadFile, {
    params: { jobId },
    file,
    fileName: file.name || 'upload',
    networkOnly: true,
    timeoutMs: null,
  });
}
