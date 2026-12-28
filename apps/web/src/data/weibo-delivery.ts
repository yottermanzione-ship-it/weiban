/** Only the native shell can check public photo bytes outside browser CORS.
 * A marker on the signed first-party URL is a preference, never authorization.
 * Standard clients keep their original URL and never load third-party resources. */
export function hasNativePhotoSupport() {
  return (
    typeof navigator !== 'undefined' &&
    /(?:^| )WeibanPublicPhotos\/1(?: |$)/.test(navigator.userAgent)
  );
}

function prefKey(owner: string) {
  const user = owner.split(':', 1)[0];
  return user && user !== 'public' ? 'weiban:photo-direct:v1:' + user : undefined;
}

export function directPhotosEnabled(owner: string) {
  const key = prefKey(owner);
  if (!key || !hasNativePhotoSupport()) return false;
  try {
    return localStorage.getItem(key) === 'on';
  } catch {
    return false;
  }
}

export function setDirectPhotos(owner: string, enabled: boolean) {
  const key = prefKey(owner);
  if (!key || !hasNativePhotoSupport()) return false;
  try {
    if (enabled) localStorage.setItem(key, 'on');
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function photoUrl(url: string | undefined, publicWeibo: boolean | undefined, owner: string) {
  if (!url || !publicWeibo || !directPhotosEnabled(owner)) return url;
  // Exact first-party links only. Never forward the temporary grant to the image host.
  const signed =
    /^(https:\/\/app\.weiban\.online\/api\/v1\/media\/[a-f0-9-]{36}\/content\?token=[a-zA-Z0-9_-]{1,1000})(#expires=\d+)?$/.exec(
      url,
    );
  return signed ? signed[1] + '&wb=1' + (signed[2] ?? '') : url;
}
