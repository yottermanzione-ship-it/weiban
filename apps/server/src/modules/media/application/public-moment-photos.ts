import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { v5 as uuidV5 } from 'uuid';
import { z } from 'zod';
import { MediaService } from './media.js';

const asset = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  file: z.string().regex(/^[a-z0-9-]+\.(webp|jpg)$/),
  title: z.string().trim().min(1).max(80),
  creator: z.string().trim().min(1).max(140),
  sourceUrl: z.url({ protocol: /^https$/ }).max(2000),
  license: z.literal('CC0-1.0'),
  licenseUrl: z.literal('https://creativecommons.org/publicdomain/zero/1.0/'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
type Asset = z.infer<typeof asset>;

export interface PublicMomentPhoto {
  mediaId: string;
  title: string;
  creator: string;
  sourceUrl: string;
  license: string;
}

@Injectable()
export class PublicMomentPhotos {
  private manifest?: Promise<Asset[]>;
  private chats?: Promise<Asset[]>;
  private readonly pending = new Map<string, Promise<PublicMomentPhoto | null>>();

  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  private directory(): string {
    return join(dirname(findPackageJSON('./', import.meta.url)!), 'assets', 'public-moments');
  }

  private async loadManifest(file = 'manifest.json'): Promise<Asset[]> {
    const entries = z
      .array(z.unknown())
      .parse(JSON.parse(await readFile(join(this.directory(), file), 'utf8')));
    return entries.flatMap((entry) => {
      const result = asset.safeParse(entry);
      return result.success ? [result.data] : [];
    });
  }

  // One trusted, bundled file per digest. No user identifier, uploaded file or remote URL is accepted.
  async pick(index: number): Promise<PublicMomentPhoto | null> {
    this.manifest ??= this.loadManifest().catch(() => []);
    const entries = await this.manifest;
    if (!entries.length) return null;
    const picked = entries[index % entries.length]!;
    return this.obtain(picked);
  }

  // Chat-only items must never enter the random public Moments pool. A topic
  // is resolved against the approved manifests, never interpreted as a URL.
  async chatCandidates(slugs: readonly string[]) {
    this.manifest ??= this.loadManifest().catch(() => []);
    this.chats ??= this.loadManifest('chat-photos.json').catch(() => []);
    const entries = [...(await this.manifest), ...(await this.chats)];
    return slugs.flatMap((slug) => {
      const entry = entries.find((e) => e.slug === slug);
      if (!entry) return [];
      return [
        {
          slug,
          title: entry.title,
          mediaId: uuidV5(`weiban:public-moment-photo:${entry.sha256}`, uuidV5.URL),
        },
      ];
    });
  }
  async confirmChatPhoto(slug: string, id: string) {
    const [item] = await this.chatCandidates([slug]);
    if (!item || item.mediaId !== id) return null;
    const entry = [...(await this.manifest!), ...(await this.chats!)].find((e) => e.slug === slug);
    return entry ? this.obtain(entry) : null;
  }

  private async obtain(picked: Asset) {
    let task = this.pending.get(picked.sha256);
    if (!task) {
      task = this.register(picked)
        .catch(() => null)
        .finally(() => this.pending.delete(picked.sha256));
      this.pending.set(picked.sha256, task);
    }
    return task;
  }

  private async register(entry: Asset): Promise<PublicMomentPhoto | null> {
    const mediaId = uuidV5(`weiban:public-moment-photo:${entry.sha256}`, uuidV5.URL);
    const ready = await this.media.findReady(mediaId);
    if (ready) {
      if (ready.ownerId !== null || ready.purpose !== 'card_template') return null;
    } else {
      const bytes = await readFile(join(this.directory(), entry.file));
      if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) return null;
      await this.media.storePublicMomentPhoto(
        mediaId,
        bytes,
        entry.file.endsWith('.webp') ? 'image/webp' : 'image/jpeg',
      );
    }
    return {
      mediaId,
      title: entry.title,
      creator: entry.creator,
      sourceUrl: entry.sourceUrl,
      license: entry.license,
    };
  }
}
