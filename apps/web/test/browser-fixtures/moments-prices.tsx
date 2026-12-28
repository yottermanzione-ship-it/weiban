import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { MediaEndpoints, type MomentsActor, type MomentsComment } from '@weiban/contracts';
import { api } from '../../src/data/client.js';
import '../../src/app/media-call.css';
import '../../src/app/ui-components.css';
import '../../../../docs/design/tokens.css';
import '../../src/app/styles.css';
import '../../src/app/shell.css';
import '../../src/app/old-ui.css';
import '../../src/app/pages-old.css';
import { MomentActorName, MomentCommentRow, MomentPhotos } from '../../src/features/moments.js';
import { Lightbox } from '../../src/features/lightbox.js';
import { ModelPriceLine } from '../../src/features/models.js';
import { isUserPriceModel } from '../../src/features/model-prices.js';
const A = '33333333-3333-4333-8333-333333333333',
  B = '44444444-4444-4444-8444-444444444444';
const actors = {
  register: () => {},
  profile: undefined,
  name: (actor: MomentsActor) => (actor.refId === A ? '角色甲' : '角色乙'),
};
const comment: MomentsComment = {
  commentId: '55555555-5555-4555-8555-555555555555',
  author: { kind: 'character', refId: A },
  replyTo: { kind: 'character', refId: B },
  replyToCommentId: null,
  mentionsUser: false,
  text: '这是一条可以回复的评论',
  createdAt: '2026-10-26T00:00:00.000Z',
};
function Photos() {
  const [opened, setOpened] = useState<number | null>(null);
  const dims = window.location.search.includes('tall')
    ? [[540, 1080]]
    : window.location.search.includes('wide')
      ? [[1080, 540]]
      : [
          [540, 1080],
          [1080, 540],
          [900, 900],
          [360, 1200],
          [360, 640],
          [480, 480],
          [640, 480],
          [0, 0],
          [480, 480],
        ];
  const images = dims.map(([w, h], i) => ({
    mediaId: '30000000-0000-4000-8000-00000000000' + i,
    width: w || null,
    height: h || null,
  }));
  return (
    <main style={{ padding: 16, maxWidth: 390 }}>
      <div style={{ marginLeft: 50 }}>
        <MomentPhotos images={images} original="https://weibo.com/1/test" onOpen={setOpened} />
        {opened !== null && (
          <Lightbox items={images} index={opened} onClose={() => setOpened(null)} />
        )}
      </div>
    </main>
  );
}
if (window.location.search.includes('photos')) {
  const native = window.location.search.includes('native');
  if (native) {
    Object.assign(api, { ownerKey: () => 'trial:session' });
    localStorage.setItem('weiban:photo-direct:v1:trial', 'on');
  }
  Object.assign(api, {
    call: async (endpoint: unknown, input: { params: { mediaId: string } }) => {
      if (endpoint !== MediaEndpoints.getMedia) throw Error('unexpected API');
      const mediaId = input.params.mediaId;
      const path = window.location.origin + '/test-photo/' + mediaId;
      const signed = 'https://app.weiban.online/api/v1/media/' + mediaId + '/content?token=fixture';
      return {
        mediaId,
        purpose: 'weibo_material',
        url: native ? signed + 'Main' : path + '/large',
        thumbnailUrl: native ? signed + 'Mini' : path + '/thumb',
        urlExpiresAt: new Date(Date.now() + 300000).toISOString(),
        mimeType: 'image/png',
      };
    },
  });
}
function Fixture() {
  const location = useLocation(),
    [replies, setReplies] = useState(0);
  return (
    <main>
      <output data-testid="route">{location.pathname}</output>
      <output data-testid="replies">{replies}</output>
      <div data-testid="likes">
        <MomentActorName actor={comment.author} actors={actors} />
      </div>
      <MomentCommentRow
        comment={comment}
        actors={actors}
        pending={false}
        onReply={() => setReplies((x) => x + 1)}
        onDelete={() => {}}
      />
      <div data-testid="minute">
        <ModelPriceLine
          scenario="voice_call"
          model={{
            pointsPerMinute: 3.25,
            pointsPerReply: 99,
            pointsPerUse: { voice_call: 99 },
            displayMultiplier: 2,
            discount: null,
          }}
        />
      </div>
      <div data-testid="old-server">
        <ModelPriceLine
          scenario="voice_call"
          model={{ pointsPerReply: 99, pointsPerUse: { voice_call: 99 } }}
        />
      </div>
      <div data-testid="public-prices">
        {[
          { name: 'Jev', scenarios: [] },
          { name: '联网搜索', scenarios: [] },
          { name: '正常聊天模型', scenarios: ['chat' as const] },
          { name: '通话模型', scenarios: ['voice_call' as const] },
        ]
          .filter(isUserPriceModel)
          .map((x) => (
            <p key={x.name}>{x.name}</p>
          ))}
      </div>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    {window.location.search.includes('photos') ? <Photos /> : <Fixture />}
  </MemoryRouter>,
);
