import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import type { z } from 'zod';
import { MediaEndpoints, type UserMediaPurpose } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { prepareImage } from '../data/picked-image.js';
import { AvatarDialog } from './avatar-dialog.js';
import { ActionSheet } from './shell-kit.js';
import { showToast } from './toast.js';
import { useAvatarGesture } from './avatar-gesture.js';
import { friendlyError } from '../data/use-remote.js';
export function AvatarEditor({
  onSaved,
  purpose = 'user_avatar',
  onPendingChange,
  onRestore,
  label = '头像',
  prominentPicker = false,
  sheet = false,
  onClose,
}: {
  onSaved: (mediaId: string) => Promise<void>;
  purpose?: z.infer<typeof UserMediaPurpose>;
  onPendingChange?: (pending: boolean) => void;
  onRestore?: () => void;
  label?: string;
  /** 仅角色资料「设置头像」弹层：整行选择按钮放大居中；其它入口保持原行样式。 */
  prominentPicker?: boolean;
  /**
   * 2026-10-26 批 U2：直接弹出来源 Action Sheet（拍照 / 从相册选择 / 取消），不渲染「选择头像」行；
   * 取消、选完裁剪上传、放弃裁剪后调用 onClose。点头像即换头像的入口（个人信息、群头像、朋友圈封面）用它。
   */
  sheet?: boolean;
  onClose?(): void;
}) {
  const { session } = useAuth();
  const owner = session
    ? { userId: session.user.userId, sessionId: session.session.sessionId }
    : null;
  const [choosing, setChoosing] = useState(sheet);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  const gallery = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{ url: string; image?: HTMLImageElement }>();
  const source = preview?.url;
  const photo = preview?.image;
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(0);
  const [y, setY] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const dimensions = { x: photo?.width ?? 1, y: photo?.height ?? 1 };
  const gesture = useAvatarGesture({ zoom, x, y }, dimensions, pending || !photo, (crop) => {
    setZoom(crop.zoom);
    setX(crop.x);
    setY(crop.y);
  });
  const canvas = useRef<HTMLCanvasElement>(null);
  const groupUpload = useRef<{ key: string; mediaId: string } | null>(null);
  // 系统选图器可能发 cancel、返回空文件列表，或直接关闭。最后一种情形保留来源菜单供重选或取消。
  useEffect(() => {
    if (!sheet) return;
    const inputs = [gallery.current, camera.current];
    const cancel = () => onCloseRef.current?.();
    inputs.forEach((input) => input?.addEventListener('cancel', cancel));
    return () => inputs.forEach((input) => input?.removeEventListener('cancel', cancel));
  }, [sheet]);
  useEffect(() => {
    if (!source) return;
    const image = new Image();
    function fail(message: string) {
      if (!canvas.current) return;
      setError(message);
      setPreview(undefined);
      if (sheet) {
        showToast(message, 2500, 'warning');
        onCloseRef.current?.();
      }
    }
    image.onload = () => {
      if (!canvas.current) return;
      if (image.width * image.height > 40_000_000) {
        fail('图片尺寸过大，请选择较小的照片');
        return;
      }
      if (!image.width || !image.height || !canvas.current.getContext('2d')) {
        fail('图片无法读取，请重新选择');
        return;
      }
      setPreview((current) => (current?.url === source ? { url: source, image } : current));
    };
    image.onerror = () => fail('图片无法读取，请重新选择');
    image.src = source;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [source, sheet]);
  // 选图只解码一次。缩放和拖动直接重绘，保证「完成」可用时画布已是当前裁剪结果。
  useLayoutEffect(() => {
    if (!photo) return;
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    const scale = (512 / Math.min(photo.width, photo.height)) * zoom;
    const width = photo.width * scale;
    const height = photo.height * scale;
    context.clearRect(0, 0, 512, 512);
    context.drawImage(
      photo,
      (512 - width) / 2 + (x * (width - 512)) / 2,
      (512 - height) / 2 + (y * (height - 512)) / 2,
      width,
      height,
    );
  }, [photo, zoom, x, y]);
  useEffect(
    () => () => {
      if (source) URL.revokeObjectURL(source);
    },
    [source],
  );
  async function select(event: ChangeEvent<HTMLInputElement>) {
    if (pending) return;
    const file = event.target.files?.[0];
    setChoosing(false);
    if (!file) {
      if (sheet) onCloseRef.current?.();
      return;
    }
    event.target.value = '';
    setPending(true);
    try {
      const { blob } = await prepareImage(file, { resize: false });
      if (!gallery.current) return;
      setPreview({ url: URL.createObjectURL(blob) });
      setZoom(1);
      setX(0);
      setY(0);
      setError('');
    } catch (e) {
      if (!gallery.current) return;
      const message = friendlyError(e);
      setError(message);
      if (sheet) {
        showToast(message, 2500, 'warning');
        onCloseRef.current?.();
      }
    } finally {
      setPending(false);
    }
  }
  async function save() {
    if (pending || !photo || !canvas.current) return;
    setPending(true);
    onPendingChange?.(true);
    setError('');
    try {
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.current!.toBlob(
          (value) => (value ? resolve(value) : reject(new Error('裁剪失败'))),
          'image/png',
        ),
      );
      if (!owner || !api.owns(owner)) throw new ApiFailure('session_changed', '登录状态已改变', 0);
      const uploadKey = JSON.stringify([source, zoom, x, y, owner.userId, owner.sessionId]);
      const media =
        (purpose === 'group_avatar' || purpose === 'moments_cover') &&
        groupUpload.current?.key === uploadKey
          ? { mediaId: groupUpload.current.mediaId }
          : await api.call(MediaEndpoints.upload, { query: { purpose }, file: blob });
      if (purpose === 'group_avatar' || purpose === 'moments_cover')
        groupUpload.current = { key: uploadKey, mediaId: media.mediaId };
      if (!api.owns(owner)) throw new ApiFailure('session_changed', '登录状态已改变', 0);
      // 用户已离开裁剪页时，不再触发第二步资料写入。
      if (!canvas.current) return;
      await onSaved(media.mediaId);
      groupUpload.current = null;
      setPreview(undefined);
      if (sheet) onCloseRef.current?.();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setPending(false);
      onPendingChange?.(false);
    }
  }
  const close = () => {
    if (sheet) onCloseRef.current?.();
  };
  return (
    <section className={sheet ? 'avatar-editor-sheet' : 'stack'}>
      {pending &&
        !source &&
        createPortal(
          <div className="toast long avatar-reading" role="status">
            正在读取图片…
          </div>,
          document.body,
        )}
      {!sheet && (
        <button
          type="button"
          className={`avatar-choose-row${prominentPicker ? ' avatar-choose-row-sheet' : ''}`}
          disabled={pending}
          onClick={() => setChoosing(true)}
        >
          <span>选择{label}</span>
          <span className="avatar-choose-arrow" aria-hidden>
            ›
          </span>
        </button>
      )}
      <input
        hidden
        ref={gallery}
        aria-label={label}
        type="file"
        disabled={pending}
        accept="image/*"
        onChange={select}
      />
      <input
        hidden
        ref={camera}
        aria-label="拍照"
        type="file"
        capture="user"
        disabled={pending}
        accept="image/*"
        onChange={select}
      />
      {/* 26 号 §2：头像来源用微信式 Action Sheet（拍照 / 从相册选择 / 取消），不再是带边框按钮的居中框 */}
      {choosing && (
        <ActionSheet
          onClose={() => {
            setChoosing(false);
            close();
          }}
          items={[
            {
              label: '拍照',
              keepOpen: sheet,
              onClick: () => camera.current?.click(),
            },
            {
              label: '从相册选择',
              keepOpen: sheet,
              onClick: () => gallery.current?.click(),
            },
            ...(onRestore
              ? [
                  {
                    label: `恢复默认${label}`,
                    disabled: pending,
                    onClick: () => onRestore(),
                  },
                ]
              : []),
          ]}
        />
      )}
      {/* 裁剪：全屏黑底（微信），底部「取消 / 完成」 */}
      {source && (
        <AvatarDialog
          label={label}
          crop
          busy={pending}
          onDismiss={() => {
            setPreview(undefined);
            close();
          }}
        >
          <h2>调整{label}</h2>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <p className="avatar-crop-tip" role="status">
            {photo ? '拖动调整位置，双指缩放' : '正在读取图片…'}
          </p>
          <canvas
            {...gesture}
            className="avatar-crop"
            ref={canvas}
            width={512}
            height={512}
            aria-label={`${label}裁剪预览`}
          />
          <details>
            <summary>精细调整</summary>
            <div className="stack">
              <label>
                缩放
                <input
                  type="range"
                  disabled={pending || !photo}
                  min="1"
                  max="3"
                  step="0.01"
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
              </label>
              <label>
                左右位置
                <input
                  type="range"
                  disabled={pending || !photo}
                  min="-1"
                  max="1"
                  step="0.01"
                  value={x}
                  onChange={(e) => setX(Number(e.target.value))}
                />
              </label>
              <label>
                上下位置
                <input
                  type="range"
                  disabled={pending || !photo}
                  min="-1"
                  max="1"
                  step="0.01"
                  value={y}
                  onChange={(e) => setY(Number(e.target.value))}
                />
              </label>
            </div>
          </details>
          <div className="avatar-crop-bar">
            <button
              type="button"
              className="avatar-crop-cancel"
              disabled={pending}
              onClick={() => {
                setPreview(undefined);
                close();
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="primary avatar-crop-done"
              disabled={pending || !photo}
              aria-busy={pending}
              onClick={() => void save()}
            >
              {pending ? '正在上传…' : '完成'}
            </button>
          </div>
        </AvatarDialog>
      )}
      {error && !source && !sheet && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}
