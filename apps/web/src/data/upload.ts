import { z } from 'zod';
import { ApiFailure } from '@weiban/client-core';
import {
  API_PREFIX,
  ApiError,
  AuthResponse,
  MediaObject,
  ImportJob,
  type UserMediaPurpose,
} from '@weiban/contracts';
import { localStore } from './client.js';
export { prepareImage } from './picked-image.js';

/*
 * 聊天图片 / 语音上传。ApiClient 的上传不支持进度和额外表单字段（语音要带 durationMs），
 * 这里用 XMLHttpRequest 直接调 POST /media（契约 MediaEndpoints.upload），响应仍按契约解析。
 */

async function token(): Promise<string> {
  const parsed = AuthResponse.safeParse(await localStore.get('session'));
  if (!parsed.success) throw new ApiFailure('unauthenticated', '请先登录', 401);
  return parsed.data.session.token;
}

export async function uploadMedia(
  purpose: z.infer<typeof UserMediaPurpose>,
  file: Blob,
  options: { durationMs?: number; onProgress?(percent: number): void; signal?: AbortSignal } = {},
): Promise<MediaObject> {
  const bearer = await token();
  const form = new FormData();
  form.set('file', file, purpose);
  if (options.durationMs !== undefined)
    form.set('durationMs', String(Math.round(options.durationMs)));
  return new Promise<MediaObject>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_PREFIX}/media?purpose=${encodeURIComponent(purpose)}`);
    xhr.setRequestHeader('Authorization', `Bearer ${bearer}`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = 60_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onProgress)
        options.onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onload = () => {
      let raw: unknown;
      try {
        raw = JSON.parse(xhr.responseText);
      } catch {
        raw = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const parsed = MediaObject.safeParse(raw);
        if (parsed.success) {
          options.onProgress?.(100);
          resolve(parsed.data);
        } else reject(new ApiFailure('unsupported', '上传结果无法识别', xhr.status));
        return;
      }
      if (xhr.status === 401) window.dispatchEvent(new Event('weiban:unauthenticated'));
      const error = ApiError.safeParse(raw);
      reject(
        new ApiFailure(
          error.success ? error.data.error.code : 'unsupported',
          error.success ? error.data.error.message : '上传失败，请稍后重试',
          xhr.status,
        ),
      );
    };
    xhr.onerror = () => reject(new ApiFailure('network_error', '网络暂不可用，请稍后重试', 0));
    xhr.ontimeout = xhr.onerror;
    options.signal?.addEventListener('abort', () => xhr.abort());
    xhr.onabort = () => reject(new ApiFailure('request_cancelled', '请求已取消', 0));
    xhr.send(form);
  });
}

/** 导入任务上传一份 .txt / .csv 或一张截图（契约 ImporterEndpoints.uploadFile，multipart 字段 file，保留原文件名）。 */
export async function uploadImportFile(jobId: string, file: File): Promise<ImportJob> {
  const bearer = await token();
  const form = new FormData();
  form.set('file', file, file.name || 'upload');
  const response = await fetch(`${API_PREFIX}/imports/${encodeURIComponent(jobId)}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
    body: form,
  }).catch(() => {
    throw new ApiFailure('network_error', '网络暂不可用，请稍后重试', 0);
  });
  const raw: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = ImportJob.safeParse(raw);
    if (parsed.success) return parsed.data;
    throw new ApiFailure('unsupported', '上传结果无法识别', response.status);
  }
  if (response.status === 401) window.dispatchEvent(new Event('weiban:unauthenticated'));
  const error = ApiError.safeParse(raw);
  throw new ApiFailure(
    error.success ? error.data.error.code : 'unsupported',
    error.success ? error.data.error.message : '上传失败，请稍后重试',
    response.status,
  );
}
