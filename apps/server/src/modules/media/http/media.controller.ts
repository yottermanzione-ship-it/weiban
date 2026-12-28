import {
  Body,
  Controller,
  Post,
  Get,
  Query,
  Param,
  UploadedFile,
  UseInterceptors,
  Res,
  Req,
  Inject,
  Optional,
  HttpCode,
  Headers,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import {
  MediaEndpoints,
  MediaAdminEndpoints,
  MediaExtraEndpoints,
  MEDIA_LIMITS,
  type MediaPurpose,
} from '@weiban/contracts';
import {
  AppError,
  CLOCK,
  RequireAuth,
  CurrentPrincipal,
  ContractPipe,
  type AuthPrincipal,
  type Clock,
} from '../../../platform/index.js';
import { MediaService } from '../application/media.js';
import { LinkPreviewService } from '../application/link-preview.js';
import { compatibleBrowserAudio } from '../infra/browser-audio.js';
const params = new ContractPipe(MediaEndpoints.getMedia.params!);

/** multipart 里的可选表单字段 durationMs（语音时长，毫秒）。 */
function parseDuration(body: { durationMs?: unknown } | undefined): number | null {
  const raw = body?.durationMs;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new AppError('bad_request', '语音时长格式不正确');
  return value;
}

const uploadInterceptor = FileInterceptor('file', {
  limits: { fileSize: MEDIA_LIMITS.imageMaxBytes, files: 1, fields: 1, fieldSize: 32 },
});

@Controller('api/v1/media')
export class MediaController {
  constructor(
    @Inject(MediaService) private readonly media: MediaService,
    @Optional() @Inject(CLOCK) private readonly clock: Clock | null = null,
  ) {}
  @Post()
  @HttpCode(201)
  @RequireAuth('user')
  @UseInterceptors(uploadInterceptor)
  upload(
    @CurrentPrincipal() me: AuthPrincipal,
    @Query(new ContractPipe(MediaEndpoints.upload.query!)) query: { purpose: MediaPurpose },
    @UploadedFile() file: { buffer: Buffer; mimetype: string },
    @Body() body: { durationMs?: unknown },
  ) {
    return this.media.upload(me.userId, query.purpose, file, { durationMs: parseDuration(body) });
  }
  @Get(':mediaId')
  @RequireAuth('user')
  get(@CurrentPrincipal() me: AuthPrincipal, @Param(params) p: { mediaId: string }) {
    return this.media.getMedia(me.userId, p.mediaId);
  }
  @Get(':mediaId/transcript')
  @RequireAuth('user')
  transcript(
    @CurrentPrincipal() me: AuthPrincipal,
    @Param(new ContractPipe(MediaExtraEndpoints.getTranscript.params!)) p: { mediaId: string },
  ) {
    return this.media.getTranscriptForUser(me.userId, p.mediaId);
  }
  @Get(':mediaId/content')
  @RequireAuth(MediaEndpoints.download.auth)
  async content(
    @Param(params) p: { mediaId: string },
    @Query(new ContractPipe(MediaEndpoints.download.query!)) q: { token: string },
    @Headers('accept') accept: string | undefined,
    @Headers('user-agent') userAgent: string | undefined,
    @Req() request: Request,
    @Res() res: Response,
  ) {
    // Express dispatches HEAD to the GET handler. Require the same expiring grant.
    // Never redirect the signed URL or expose a path for private media.
    if (request.method === 'HEAD' && request.headers['x-weiban-public-photo'] === '1') {
      const photo = await this.media.publicWeiboSource(p.mediaId, q.token);
      res.setHeader('Vary', 'X-Weiban-Public-Photo');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Weiban-Photo-Source', photo.url);
      res.setHeader('X-Weiban-Photo-SHA256', photo.hash);
      res.setHeader('X-Weiban-Photo-Variant', photo.variant);
      res.status(200).end();
      return;
    }
    const authorized = await this.media.download(p.mediaId, q.token, accept);
    const media = await compatibleBrowserAudio(authorized, userAgent, {
      cacheKey: authorized.cacheKey,
      ...(this.clock ? { nowMs: this.clock.nowMs() } : {}),
    });
    res.setHeader('Content-Type', media.mimeType);
    res.setHeader('Vary', 'Accept, User-Agent');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    let body = media.body;
    if (media.mimeType.startsWith('audio/')) {
      res.setHeader('Accept-Ranges', 'bytes');
      const ranges = /^bytes=/i.test(request.headers.range ?? '')
        ? request.range(body.length, { combine: true })
        : undefined;
      if (ranges === -1) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${body.length}`);
        res.setHeader('Content-Length', 0);
        res.end();
        return;
      }
      // 多段或格式不正确的Range按HTTP允许的方式忽略；不返回伪造的分段数据。
      if (Array.isArray(ranges) && ranges.type.toLowerCase() === 'bytes' && ranges.length === 1) {
        const { start, end } = ranges[0]!;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${body.length}`);
        body = body.subarray(start, end + 1);
      }
    }
    res.setHeader('Content-Length', body.length);
    res.end(body);
  }
}

@Controller('api/v1/admin/media')
export class MediaAdminController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}
  @Post()
  @HttpCode(201)
  @RequireAuth('admin')
  @UseInterceptors(uploadInterceptor)
  upload(
    @CurrentPrincipal() me: AuthPrincipal,
    @Query(new ContractPipe(MediaAdminEndpoints.adminUpload.query!))
    query: { purpose: MediaPurpose },
    @UploadedFile() file: { buffer: Buffer; mimetype: string },
    @Body() body: { durationMs?: unknown },
  ) {
    return this.media.upload(me.userId, query.purpose, file, {
      admin: true,
      durationMs: parseDuration(body),
    });
  }
}

@Controller('api/v1/links')
export class LinkPreviewController {
  constructor(@Inject(LinkPreviewService) private readonly links: LinkPreviewService) {}
  @Post('preview')
  @HttpCode(200)
  @RequireAuth('user')
  preview(
    @CurrentPrincipal() me: AuthPrincipal,
    @Body(new ContractPipe(MediaExtraEndpoints.previewLink.body!)) body: { url: string },
  ) {
    return this.links.previewForUser(me.userId, body.url);
  }
}
