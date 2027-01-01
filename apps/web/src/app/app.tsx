import { AccountDeletedPage } from '../features/account-deleted.js';
import {
  lazy,
  useCallback,
  useEffect,
  useState,
  type ComponentType,
  type PropsWithChildren,
} from 'react';
import { loadChunk, RouteBoundary } from './route-boundary.js';
import { NavLink, Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { RouteMotion } from '../features/route-motion.js';
import { BackArrow, ComingSoonPage, useBack } from '../features/shell-kit.js';
import { ChatProvider, useChat } from './chat.js';
import { AuthProvider, useAuth } from './auth.js';
import { preloadIcons } from './preload.js';
import { ConversationListPage } from '../features/conversation-list.js';
import { ConversationPage } from '../features/chat.js';
import { AuthPage } from '../features/auth-page.js';
import { PhoneSettingsPage as BindingRequired } from '../features/phone-auth.js';
import { PhoneNotice, usePhonePolicy } from '../features/phone-notice.js';
import { BootSplash } from '../features/splash.js';
import { EcologyInsufficientNotice } from '../features/ecology-insufficient-notice.js';
import { OnboardingGuidePage, OnboardingGuideProvider } from '../features/onboarding-guide.js';
import { PermissionsOnboarding } from '../features/permissions-onboarding.js';
import { RecapAutoShow } from '../features/recap.js';
import { AnnualLetterPage } from '../features/annual-letter.js';
import { MiniAppFrame, MiniAppsHomePage, miniAppFor } from '../features/miniapps.js';
import { ReleaseCenter, useAnnouncementUnread } from '../features/release-center.js';
import { aiStickerSettingsPath } from '../features/ai-sticker-notice.js';
import { CallProvider } from '../features/call.js';
import { showToast, SnackbarHost, ToastHost } from '../features/toast.js';
import { AchievementWatcher, useAchievementsDot } from '../features/achievement-watcher.js';
import { ActivityDock } from '../features/activity-dock.js';
import { useMomentsBadge, useNewFriendsDot } from '../features/tab-badges.js';

function lazyRoute<K extends string, M extends Record<K, ComponentType>>(
  load: () => Promise<M>,
  exportName: K,
) {
  return lazy(() => loadChunk(load).then((mod) => ({ default: mod[exportName] })));
}

const CallLinkPage = lazyRoute(() => import('../features/call-screen.js'), 'CallLinkPage');

const SupportPage = lazyRoute(() => import('../features/support.js'), 'SupportPage');
const SupportCreatePage = lazyRoute(() => import('../features/support.js'), 'SupportCreatePage');
const SupportDetailPage = lazyRoute(() => import('../features/support.js'), 'SupportDetailPage');

const StickerStorePage = lazyRoute(
  () => import('../features/sticker-store.js'),
  'StickerStorePage',
);
const StickerStoreDetailPage = lazyRoute(
  () => import('../features/sticker-store.js'),
  'StickerStoreDetailPage',
);

const UserStatusPage = lazyRoute(() => import('../features/user-status.js'), 'UserStatusPage');
const PluginsPage = lazyRoute(() => import('../features/plugins.js'), 'PluginsPage');
const EcologyPage = lazyRoute(() => import('../features/ecology.js'), 'EcologyPage');
const MurmursPage = lazyRoute(() => import('../features/murmurs.js'), 'MurmursPage');
const MemoriesPage = lazyRoute(() => import('../features/memories.js'), 'MemoriesPage');
const ChatSettingsPage = lazyRoute(
  () => import('../features/chat-settings.js'),
  'ChatSettingsPage',
);
const ChatBackgroundPage = lazyRoute(
  () => import('../features/chat-background.js'),
  'ChatBackgroundPage',
);

const ContactsPage = lazyRoute(() => import('../features/contacts.js'), 'ContactsPage');
const DiscoverPage = lazyRoute(() => import('../features/contacts.js'), 'DiscoverPage');
const CharacterPage = lazyRoute(() => import('../features/contacts.js'), 'CharacterPage');
const RolePlazaPage = lazyRoute(() => import('../features/contacts.js'), 'RolePlazaPage');

const AboutPage = lazyRoute(() => import('../features/release.js'), 'AboutPage');
const AnnouncementsPage = lazyRoute(() => import('../features/release.js'), 'AnnouncementsPage');
const ReleaseNotesPage = lazyRoute(() => import('../features/release.js'), 'ReleaseNotesPage');

const MePage = lazyRoute(() => import('../features/me.js'), 'MePage');
const ServicesPage = lazyRoute(() => import('../features/me.js'), 'ServicesPage');

const ProfilePage = lazyRoute(() => import('../features/profile.js'), 'ProfilePage');

const AliasEditPage = lazyRoute(() => import('../features/profile-edit.js'), 'AliasEditPage');
const AliasInfoPage = lazyRoute(() => import('../features/profile-edit.js'), 'AliasInfoPage');
const ProfileAboutPage = lazyRoute(() => import('../features/profile-edit.js'), 'ProfileAboutPage');
const ProfileBirthdayPage = lazyRoute(
  () => import('../features/profile-edit.js'),
  'ProfileBirthdayPage',
);
const ProfileGenderPage = lazyRoute(
  () => import('../features/profile-edit.js'),
  'ProfileGenderPage',
);
const ProfileNicknamePage = lazyRoute(
  () => import('../features/profile-edit.js'),
  'ProfileNicknamePage',
);
const ProfileNudgePage = lazyRoute(() => import('../features/profile-edit.js'), 'ProfileNudgePage');
const ProfileRegionGroupPage = lazyRoute(
  () => import('../features/profile-edit.js'),
  'ProfileRegionGroupPage',
);
const ProfileRegionPage = lazyRoute(
  () => import('../features/profile-edit.js'),
  'ProfileRegionPage',
);

const CharacterRemarkPage = lazyRoute(
  () => import('../features/contact-edit.js'),
  'CharacterRemarkPage',
);
const SettingsPage = lazyRoute(() => import('../features/settings.js'), 'SettingsPage');
const NotificationSettingsPage = lazyRoute(
  () => import('../features/settings.js'),
  'NotificationSettingsPage',
);
const ChatPreferencesPage = lazyRoute(
  () => import('../features/settings.js'),
  'ChatPreferencesPage',
);
const BackgroundListPage = lazyRoute(
  () => import('../features/chat-background.js'),
  'BackgroundListPage',
);
const AiStickerSettingsPage = lazyRoute(
  () => import('../features/ai-sticker-settings.js'),
  'AiStickerSettingsPage',
);

const WalletPage = lazyRoute(() => import('../features/wallet.js'), 'WalletPage');
const LedgerPage = lazyRoute(() => import('../features/wallet.js'), 'LedgerPage');
const PricesPage = lazyRoute(() => import('../features/wallet.js'), 'PricesPage');
const RechargePage = lazyRoute(() => import('../features/wallet.js'), 'RechargePage');

const MembershipPage = lazyRoute(() => import('../features/membership.js'), 'MembershipPage');

const CharacterModelPage = lazyRoute(() => import('../features/models.js'), 'CharacterModelPage');
const CharacterScenarioPickerPage = lazyRoute(
  () => import('../features/models.js'),
  'CharacterScenarioPickerPage',
);
const ModelsPage = lazyRoute(() => import('../features/models.js'), 'ModelsPage');
const ScenarioModelPage = lazyRoute(() => import('../features/models.js'), 'ScenarioModelPage');

const LeaderboardPage = lazyRoute(() => import('../features/leaderboard.js'), 'LeaderboardPage');
const UsagePage = lazyRoute(() => import('../features/usage.js'), 'UsagePage');

const CreateCustomCharacterPage = lazyRoute(
  () => import('../features/custom-character.js'),
  'CreateCustomCharacterPage',
);
const EditCustomCharacterPage = lazyRoute(
  () => import('../features/custom-character.js'),
  'EditCustomCharacterPage',
);

const ChangePasswordPage = lazyRoute(
  () => import('../features/phone-password.js'),
  'ChangePasswordPage',
);
const PhoneSettingsPage = lazyRoute(() => import('../features/phone-auth.js'), 'PhoneSettingsPage');
const AccountSecurityPage = lazyRoute(
  () => import('../features/account-settings.js'),
  'AccountSecurityPage',
);
const PrivacySettingsPage = lazyRoute(
  () => import('../features/account-settings.js'),
  'PrivacySettingsPage',
);
const GeneralSettingsPage = lazyRoute(
  () => import('../features/account-settings.js'),
  'GeneralSettingsPage',
);

const TimelinePage = lazyRoute(() => import('../features/timeline.js'), 'TimelinePage');
const AnniversariesPage = lazyRoute(() => import('../features/growth.js'), 'AnniversariesPage');

const PeriodPage = lazyRoute(() => import('../features/period.js'), 'PeriodPage');
const PeriodDayPage = lazyRoute(() => import('../features/period.js'), 'PeriodDayPage');
const PeriodHistoryPage = lazyRoute(() => import('../features/period.js'), 'PeriodHistoryPage');
const PeriodAuthorizationPage = lazyRoute(
  () => import('../features/period.js'),
  'PeriodAuthorizationPage',
);
const PeriodSettingsPage = lazyRoute(() => import('../features/period.js'), 'PeriodSettingsPage');

const GroupListPage = lazyRoute(() => import('../features/groups.js'), 'GroupListPage');
const GroupSettingsPage = lazyRoute(() => import('../features/groups.js'), 'GroupSettingsPage');
const SelectMembersPage = lazyRoute(() => import('../features/groups.js'), 'SelectMembersPage');

const CharacterMomentsPage = lazyRoute(
  () => import('../features/moments.js'),
  'CharacterMomentsPage',
);
const ComposeMomentPage = lazyRoute(() => import('../features/moments.js'), 'ComposeMomentPage');
const MomentDetailPage = lazyRoute(() => import('../features/moments.js'), 'MomentDetailPage');
const MomentsFeedPage = lazyRoute(() => import('../features/moments.js'), 'MomentsFeedPage');
const MomentsNotificationsPage = lazyRoute(
  () => import('../features/moments.js'),
  'MomentsNotificationsPage',
);
const MyMomentsPage = lazyRoute(() => import('../features/moments.js'), 'MyMomentsPage');

const NewFriendsPage = lazyRoute(() => import('../features/new-friends.js'), 'NewFriendsPage');
const RelationsPage = lazyRoute(() => import('../features/relations.js'), 'RelationsPage');
const MyStickersPage = lazyRoute(() => import('../features/stickers.js'), 'MyStickersPage');
const VoicePickerPage = lazyRoute(() => import('../features/voices.js'), 'VoicePickerPage');
const CustomVoicePage = lazyRoute(() => import('../features/personal-voice.js'), 'CustomVoicePage');

const AchievementsPage = lazyRoute(() => import('../features/cards.js'), 'AchievementsPage');
const CardAlbumPage = lazyRoute(() => import('../features/cards.js'), 'CardAlbumPage');
const CardAlbumsPage = lazyRoute(() => import('../features/cards.js'), 'CardAlbumsPage');
const FamiliarityOverviewPage = lazyRoute(
  () => import('../features/cards.js'),
  'FamiliarityOverviewPage',
);

const FavoriteDetailPage = lazyRoute(
  () => import('../features/favorites.js'),
  'FavoriteDetailPage',
);
const FavoritesPage = lazyRoute(() => import('../features/favorites.js'), 'FavoritesPage');

const ConversationHitsPage = lazyRoute(
  () => import('../features/search.js'),
  'ConversationHitsPage',
);
const ConversationSearchPage = lazyRoute(
  () => import('../features/search.js'),
  'ConversationSearchPage',
);
const GlobalSearchPage = lazyRoute(() => import('../features/search.js'), 'GlobalSearchPage');

const ShareEditorPage = lazyRoute(() => import('../features/share.js'), 'ShareEditorPage');

const ImportListPage = lazyRoute(() => import('../features/import.js'), 'ImportListPage');
const ImportPage = lazyRoute(() => import('../features/import.js'), 'ImportPage');

const SupplementPage = lazyRoute(() => import('../features/supplement.js'), 'SupplementPage');
const CharacterPersonaPage = lazyRoute(
  () => import('../features/character-persona.js'),
  'CharacterPersonaPage',
);
const AccountDeletionPage = lazyRoute(
  () => import('../features/account-deletion.js'),
  'AccountDeletionPage',
);

const AdoptPage = lazyRoute(() => import('../features/pets.js'), 'AdoptPage');
const PetPage = lazyRoute(() => import('../features/pets.js'), 'PetPage');
const PetWithPage = lazyRoute(() => import('../features/pets.js'), 'PetWithPage');
const PetsPage = lazyRoute(() => import('../features/pets.js'), 'PetsPage');

const AuthorPage = lazyRoute(() => import('../features/plaza.js'), 'AuthorPage');
const MyWorksPage = lazyRoute(() => import('../features/plaza.js'), 'MyWorksPage');
const PlazaProfilePage = lazyRoute(() => import('../features/plaza.js'), 'PlazaProfilePage');
const PublishPage = lazyRoute(() => import('../features/plaza.js'), 'PublishPage');
const ReportPage = lazyRoute(() => import('../features/plaza.js'), 'ReportPage');
const WorkPage = lazyRoute(() => import('../features/plaza.js'), 'WorkPage');

const OfficialRolePage = lazyRoute(() => import('../features/role-plaza.js'), 'OfficialRolePage');
const RoleCreatePage = lazyRoute(() => import('../features/role-plaza.js'), 'RoleCreatePage');
const RolePlazaHubPage = lazyRoute(() => import('../features/role-plaza.js'), 'RolePlazaHubPage');
const RoleRequestDetailPage = lazyRoute(
  () => import('../features/role-plaza.js'),
  'RoleRequestDetailPage',
);
const RoleRequestFormPage = lazyRoute(
  () => import('../features/role-plaza.js'),
  'RoleRequestFormPage',
);
const RoleRequestListPage = lazyRoute(
  () => import('../features/role-plaza.js'),
  'RoleRequestListPage',
);

const DailyHistoryPage = lazyRoute(() => import('../features/play.js'), 'DailyHistoryPage');
const DailyQuestionPage = lazyRoute(() => import('../features/play.js'), 'DailyQuestionPage');
const FocusPage = lazyRoute(() => import('../features/play.js'), 'FocusPage');
const LetterPage = lazyRoute(() => import('../features/play.js'), 'LetterPage');
const LettersPage = lazyRoute(() => import('../features/play.js'), 'LettersPage');
const ReminderEditPage = lazyRoute(() => import('../features/play.js'), 'ReminderEditPage');
const RemindersPage = lazyRoute(() => import('../features/play.js'), 'RemindersPage');
const WishlistPage = lazyRoute(() => import('../features/play.js'), 'WishlistPage');
const WishlistsPage = lazyRoute(() => import('../features/play.js'), 'WishlistsPage');
const WriteLetterPage = lazyRoute(() => import('../features/play.js'), 'WriteLetterPage');
/** 这些页面自带返回按钮，不显示通用顶栏。 */
const ownHeader = [
  /^\/help\/guide$/,
  /^\/(sticker-store|support)(\/|$)/,
  /^\/me\/status$/,
  /^\/settings\/plugins$/,
  /^\/characters\/[^/]+\/(timeline|anniversaries|annual-letter|moments|relations|voice(\/custom)?|cards|supplement|memories|murmurs|persona)\/?$/,
  /^\/(imports|pets|plaza|play|roles|role-requests)(\/|$)/,
  /^\/settings\/delete-account$/,
  /^\/(share|search)(\/|$)/,
  /^\/me\/favorites/,
  /^\/services\/period/,
  /^\/(contacts\/(new|groups|add)|groups\/new|moments|me\/moments|me\/stickers|calls\/)/,
  // 换壳后用统一标题栏 NavBar 的页面
  /^\/(coming-soon|miniapps|discover\/plaza)(\/|$)/,
  /^\/(services|settings)$/,
  /^\/settings\/(about|announcements|release-notes)$/,
  // 含「某场景用哪个模型」子页：它自己也挂了 NavBar，漏登记会出现两条返回箭头
  /^\/characters\/[^/]+\/model(\/[^/]+)?$/,
  // 旧版界面（06-old-ui-spec）改用 NavBar 的页面
  /^\/settings\/(security|phone|password|privacy|general|ai-stickers|notifications|chat|backgrounds)$/,
  /^\/services\/proactive$/,
  /^\/services\/ecology$/,
  // 10-25：好感度总览自带 NavBar；漏登记时通用顶栏会再画一条返回箭头（截图的「两个 <」）
  /^\/services\/familiarity$/,
  /^\/characters\/[^/]+$/,
  /^\/characters\/custom(\/|$)/,
  /^\/profile(\/|$)/,
  // 10-21 G2：备注编辑页（3.27 关系类型页已删除）
  /^\/characters\/[^/]+\/remark$/,
  /^\/(wallet|ledger|prices|usage|models|leaderboard|membership)(\/|$)/,
];
function TopBack({ fallback }: { fallback: string }) {
  const back = useBack(fallback);
  return (
    <button type="button" className="text-button" onClick={back} aria-label="返回">
      <BackArrow />
      返回
    </button>
  );
}
/**
 * 底部标签图标（2026-10-18 换用内联单色线条图）。
 * 之前用 design-assets 里的灰度 png 当遮罩，png 自带灰底，mask 之后变成一整块实心方块。
 * 内联 SVG 走 currentColor：未选中灰、选中绿，跟微信一致。
 */
function TabGlyph({ index }: { index: number }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 } as const;
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden focusable="false">
      {index === 0 && (
        <path
          {...common}
          d="M12 3.5c-4.97 0-9 3.36-9 7.5 0 2.3 1.26 4.35 3.25 5.72-.16 1.2-.78 2.5-1.86 3.53 1.68-.15 3.4-.83 4.6-1.72.92.24 1.93.37 3.01.37 4.97 0 9-3.36 9-7.5S16.97 3.5 12 3.5Z"
        />
      )}
      {index === 1 && (
        <g {...common}>
          <circle cx="9" cy="8.5" r="3" />
          <path d="M3.5 19c0-3.04 2.46-5.5 5.5-5.5s5.5 2.46 5.5 5.5" />
          <path d="M15.5 6.3a3 3 0 0 1 0 5.4M17 13.6c1.9.8 3 2.4 3 4.4" />
        </g>
      )}
      {index === 2 && (
        <g {...common}>
          <circle cx="12" cy="12" r="8.5" />
          {/* 实心指针：只有描边时缩小会看成一道斜杠 */}
          <path d="M15.6 8.4l-2.3 5.5-5.5 2.3 2.3-5.5 5.5-2.3Z" fill="currentColor" stroke="none" />
        </g>
      )}
      {index === 3 && (
        <g {...common}>
          <circle cx="12" cy="8" r="3.6" />
          <path d="M4.8 20c0-3.6 3.2-6 7.2-6s7.2 2.4 7.2 6" />
        </g>
      )}
    </svg>
  );
}
/** 底部标签栏（规格 4.1）：单色线条图标随选中变色，10 号字，角标。 */
export function TabBar({ hidden }: { hidden: boolean }) {
  const badge = useMomentsBadge();
  const achievements = useAchievementsDot();
  const friends = useNewFriendsDot();
  const announcements = useAnnouncementUnread();
  const { state } = useChat();
  const unread = state.conversations
    .filter((c) => !c.state.muted && !c.state.hidden)
    .reduce((total, c) => total + c.unreadCount, 0);
  const tabs = [
    { to: '/chat', label: '微伴', index: 0, count: unread, dot: false },
    { to: '/contacts', label: '通讯录', index: 1, count: 0, dot: friends },
    {
      to: '/discover',
      label: '发现',
      index: 2,
      count: badge?.unseenInteractionCount ?? 0,
      dot: achievements.any || (!!badge && badge.unseenPostCount > 0),
    },
    { to: '/me', label: '我', index: 3, count: 0, dot: announcements > 0 },
  ];
  return (
    <nav className={`tabbar ${hidden ? 'hidden' : ''}`} aria-label="主导航">
      {tabs.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          replace
          data-guide={
            tab.to === '/discover' ? 'nav-discover' : tab.to === '/me' ? 'nav-me' : undefined
          }
        >
          {() => (
            <>
              <span className="tab-icon">
                <TabGlyph index={tab.index} />
                {tab.count > 0 ? (
                  <span className="tab-badge" aria-label={`${tab.count} 条未读`}>
                    {tab.count > 99 ? '99+' : tab.count}
                  </span>
                ) : (
                  tab.dot && <span className="tab-dot" aria-label="有新内容" />
                )}
              </span>
              <span>{tab.label}</span>
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
function Shell({ phone }: { phone: ReturnType<typeof usePhonePolicy> }) {
  const auth = useAuth();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [offline, setOffline] = useState(!navigator.onLine);
  const [permissionPromptActive, setPermissionPromptActive] = useState(false);
  useEffect(() => {
    if (auth.session) void preloadIcons();
  }, [auth.session]);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  // 加载中由上层的启动页盖住
  if (auth.loading) return null;
  if (auth.accountDeleted) return <AccountDeletedPage />;
  if (!auth.session)
    return (
      <>
        <AuthPage />
        <ToastHost />
        <SnackbarHost />
      </>
    );
  if (phone.checking)
    return (
      <main className="auth-page wx-auth">
        <div className="wx-auth-top">
          <button
            type="button"
            className="text-button"
            onClick={() => void auth.logout().catch(() => showToast('退出失败，请重试'))}
          >
            退出登录
          </button>
        </div>
        <div className="wx-auth-form wb-phone-form">
          <p role="status" className="empty">
            正在核对账号…
          </p>
          <button type="button" className="wx-auth-link" onClick={phone.retry}>
            重新核对
          </button>
        </div>
        <ToastHost />
      </main>
    );
  if (phone.required)
    return (
      <>
        <BindingRequired key={auth.session.session.sessionId} required />
        <ToastHost />
      </>
    );
  const firstProfile = !auth.session.user.profileCompleted;
  const onboarding = auth.onboarding || firstProfile || searchParams.get('onboarding') === '1';
  if (!firstProfile && auth.onboarding && ['/', '/chat'].includes(location.pathname))
    return <Navigate to="/discover?onboarding=1" replace />;
  if (firstProfile && location.pathname !== '/profile') return <Navigate to="/profile" replace />;
  const roots = ['/chat', '/contacts', '/discover', '/me'];
  const miniApp = onboarding ? undefined : miniAppFor(location.pathname);
  // 旧版（微信）规则：标签栏只在四个标签页出现（规格 4.1）。
  const showTabs = !onboarding && !miniApp && roots.includes(location.pathname);
  return (
    <SessionProviders key={auth.session.session.sessionId}>
      <OnboardingGuideProvider
        key={`${auth.session.user.userId}:${auth.session.session.sessionId}`}
        userId={auth.session.user.userId}
        autoEnabled={!onboarding}
      >
        <div
          className={`app-shell ${showTabs ? 'with-tabs' : ''} ${location.pathname === '/chat' ? 'on-chat-list' : ''}`}
          key={`${auth.session.user.userId}:${auth.session.session.sessionId}`}
        >
          <ActivityDock />
          {offline && !/^\/chat\/[^/]+\/?$/.test(location.pathname) && (
            <div role="status" className="offline">
              网络暂不可用，正在显示本机保存的内容
            </div>
          )}
          <RouteMotion>
            {!onboarding &&
              !miniApp &&
              !roots.includes(location.pathname) &&
              !location.pathname.startsWith('/chat/') &&
              !ownHeader.some((pattern) => pattern.test(location.pathname)) && (
                <header className="topbar">
                  <TopBack
                    fallback={
                      [
                        '/wallet',
                        '/models',
                        '/ledger',
                        '/prices',
                        '/leaderboard',
                        '/usage',
                        '/services/proactive',
                        '/services/familiarity',
                      ].includes(location.pathname)
                        ? '/services'
                        : ['/settings/security', '/settings/privacy', '/settings/general'].includes(
                              location.pathname,
                            )
                          ? '/settings'
                          : '/me'
                    }
                  />
                </header>
              )}
            {(() => {
              const routes = (
                <RouteBoundary path={location.pathname} canReturn={!onboarding}>
                  <Routes location={location}>
                    <Route
                      path="/"
                      element={
                        <Navigate
                          to={auth.session.user.profileCompleted ? '/chat' : '/profile'}
                          replace
                        />
                      }
                    />
                    <Route path="/me" element={<MePage />} />
                    <Route path="/profile" element={<ProfilePage />} />
                    {/* 10-21 G2：个人信息各项编辑改为整页推入的二级页面 */}
                    <Route path="/profile/nickname" element={<ProfileNicknamePage />} />
                    <Route path="/profile/gender" element={<ProfileGenderPage />} />
                    <Route path="/profile/birthday" element={<ProfileBirthdayPage />} />
                    <Route path="/profile/region" element={<ProfileRegionPage />} />
                    <Route path="/profile/region/:group" element={<ProfileRegionGroupPage />} />
                    <Route path="/profile/about" element={<ProfileAboutPage />} />
                    <Route path="/profile/nudge" element={<ProfileNudgePage />} />
                    <Route path="/profile/alias" element={<AliasInfoPage />} />
                    <Route path="/profile/alias/edit" element={<AliasEditPage />} />
                    <Route path="/settings" element={<SettingsPage />} />
                    <Route path="/settings/notifications" element={<NotificationSettingsPage />} />
                    <Route path="/settings/chat" element={<ChatPreferencesPage />} />
                    <Route path="/settings/backgrounds" element={<BackgroundListPage />} />
                    <Route path="/help/guide" element={<OnboardingGuidePage />} />
                    <Route path="/services" element={<ServicesPage />} />
                    <Route path="/wallet" element={<WalletPage />} />
                    <Route path="/membership" element={<MembershipPage />} />
                    <Route path="/wallet/recharge" element={<RechargePage />} />
                    <Route path="/ledger" element={<LedgerPage />} />
                    <Route path="/prices" element={<PricesPage />} />
                    <Route path="/models" element={<ModelsPage />} />
                    <Route path="/models/scenario/:scenario" element={<ScenarioModelPage />} />
                    <Route path="/leaderboard" element={<LeaderboardPage />} />
                    <Route path="/usage" element={<UsagePage />} />
                    <Route path="/characters/custom/new" element={<CreateCustomCharacterPage />} />
                    <Route
                      path="/characters/custom/:characterId/edit"
                      element={<EditCustomCharacterPage />}
                    />
                    <Route path="/settings/security" element={<AccountSecurityPage />} />
                    <Route path="/settings/password" element={<ChangePasswordPage />} />
                    <Route path="/settings/phone" element={<PhoneSettingsPage />} />
                    <Route path="/settings/privacy" element={<PrivacySettingsPage />} />
                    <Route path="/settings/general" element={<GeneralSettingsPage />} />
                    <Route path={aiStickerSettingsPath} element={<AiStickerSettingsPage />} />
                    {/* v5 角色生态：「主动消息与免打扰」由角色生态代替（17 号 §3 不做免打扰）。 */}
                    <Route
                      path="/services/proactive"
                      element={<Navigate to="/services/ecology" replace />}
                    />
                    <Route path="/services/ecology" element={<EcologyPage />} />
                    <Route path="/services/period" element={<PeriodPage />} />
                    <Route path="/services/period/day/:date" element={<PeriodDayPage />} />
                    <Route path="/services/period/history" element={<PeriodHistoryPage />} />
                    <Route
                      path="/services/period/authorization"
                      element={<PeriodAuthorizationPage />}
                    />
                    <Route path="/services/period/settings" element={<PeriodSettingsPage />} />
                    <Route path="/chat" element={<ConversationListPage />} />
                    <Route
                      path="/chat/:conversationId"
                      element={<ConversationPage permissionPromptActive={permissionPromptActive} />}
                    />
                    <Route path="/chat/:conversationId/settings" element={<ChatSettingsPage />} />
                    <Route
                      path="/chat/:conversationId/background"
                      element={<ChatBackgroundPage />}
                    />
                    <Route path="/characters/:characterId/memories" element={<MemoriesPage />} />
                    <Route path="/characters/:characterId/timeline" element={<TimelinePage />} />
                    <Route path="/characters/:characterId/murmurs" element={<MurmursPage />} />
                    <Route
                      path="/characters/:characterId/moments"
                      element={<CharacterMomentsPage />}
                    />
                    <Route path="/characters/:characterId/relations" element={<RelationsPage />} />
                    <Route
                      path="/characters/:characterId/remark"
                      element={<CharacterRemarkPage />}
                    />
                    {/* 3.27（H1）：关系类型页已删除，旧链接回到角色资料 */}
                    <Route
                      path="/characters/:characterId/relationship"
                      element={<Navigate to=".." relative="path" replace />}
                    />
                    <Route path="/contacts/new" element={<NewFriendsPage />} />
                    <Route path="/contacts/groups" element={<GroupListPage />} />
                    <Route path="/groups/new" element={<SelectMembersPage />} />
                    <Route path="/chat/:conversationId/group" element={<GroupSettingsPage />} />
                    <Route path="/moments" element={<MomentsFeedPage />} />
                    <Route path="/moments/new" element={<ComposeMomentPage />} />
                    <Route path="/moments/notifications" element={<MomentsNotificationsPage />} />
                    <Route path="/moments/posts/:postId" element={<MomentDetailPage />} />
                    <Route path="/me/moments" element={<MyMomentsPage />} />
                    <Route
                      path="/characters/:characterId/anniversaries"
                      element={<AnniversariesPage />}
                    />
                    <Route
                      path="/characters/:characterId/annual-letter"
                      element={<AnnualLetterPage />}
                    />
                    <Route path="/sticker-store" element={<StickerStorePage />} />
                    <Route path="/sticker-store/mine" element={<StickerStorePage />} />
                    <Route path="/sticker-store/:packId" element={<StickerStoreDetailPage />} />
                    <Route path="/support" element={<SupportPage />} />
                    <Route path="/support/new" element={<SupportCreatePage />} />
                    <Route path="/support/tickets/:ticketId" element={<SupportDetailPage />} />
                    <Route path="/me/status" element={<UserStatusPage />} />
                    <Route path="/settings/plugins" element={<PluginsPage />} />
                    <Route path="/me/stickers" element={<MyStickersPage />} />
                    <Route path="/me/favorites" element={<FavoritesPage />} />
                    <Route path="/me/favorites/:favoriteId" element={<FavoriteDetailPage />} />
                    <Route path="/services/cards" element={<CardAlbumsPage />} />
                    <Route path="/services/achievements" element={<AchievementsPage />} />
                    <Route path="/services/familiarity" element={<FamiliarityOverviewPage />} />
                    <Route path="/characters/:characterId/cards" element={<CardAlbumPage />} />
                    <Route path="/search" element={<GlobalSearchPage />} />
                    <Route path="/search/:conversationId" element={<ConversationHitsPage />} />
                    <Route
                      path="/chat/:conversationId/search"
                      element={<ConversationSearchPage />}
                    />
                    <Route path="/share" element={<ShareEditorPage />} />
                    <Route path="/imports" element={<ImportListPage />} />
                    <Route path="/imports/new" element={<ImportPage />} />
                    <Route path="/imports/:jobId" element={<ImportPage />} />
                    <Route
                      path="/characters/:characterId/supplement"
                      element={<SupplementPage />}
                    />
                    <Route
                      path="/characters/:characterId/persona"
                      element={<CharacterPersonaPage />}
                    />
                    <Route path="/settings/delete-account" element={<AccountDeletionPage />} />
                    <Route path="/services/pets" element={<PetsPage />} />
                    <Route path="/pets/adopt" element={<AdoptPage />} />
                    <Route path="/pets/:petId" element={<PetPage />} />
                    <Route path="/play/daily" element={<DailyQuestionPage />} />
                    <Route path="/play/daily/history" element={<DailyHistoryPage />} />
                    <Route path="/play/wishlists" element={<WishlistsPage />} />
                    <Route path="/play/wishlists/:characterId" element={<WishlistPage />} />
                    <Route path="/play/letters" element={<LettersPage />} />
                    <Route path="/play/letters/new" element={<WriteLetterPage />} />
                    <Route path="/play/letters/:letterId" element={<LetterPage />} />
                    <Route path="/play/focus" element={<FocusPage />} />
                    <Route path="/play/reminders" element={<RemindersPage />} />
                    <Route path="/play/reminders/:reminderId" element={<ReminderEditPage />} />
                    <Route path="/plaza/works/:workId" element={<WorkPage />} />
                    <Route path="/plaza/authors/:authorId" element={<AuthorPage />} />
                    <Route path="/plaza/me" element={<MyWorksPage />} />
                    <Route path="/plaza/profile" element={<PlazaProfilePage />} />
                    <Route path="/plaza/publish" element={<PublishPage />} />
                    <Route path="/plaza/report" element={<ReportPage />} />
                    <Route path="/characters/:characterId/voice" element={<VoicePickerPage />} />
                    <Route
                      path="/characters/:characterId/voice/custom"
                      element={<CustomVoicePage />}
                    />
                    <Route path="/calls/:callId" element={<CallLinkPage />} />
                    <Route path="/coming-soon/:feature" element={<ComingSoonPage />} />
                    <Route path="/miniapps" element={<MiniAppsHomePage />} />
                    <Route path="/discover/plaza" element={<Navigate to="/plaza" replace />} />
                    <Route path="/contacts/add" element={<RolePlazaPage />} />
                    <Route path="/plaza" element={<RolePlazaHubPage />} />
                    <Route path="/plaza/official/:characterId" element={<OfficialRolePage />} />
                    <Route path="/roles/create" element={<RoleCreatePage />} />
                    <Route path="/role-requests" element={<RoleRequestListPage />} />
                    <Route path="/role-requests/new" element={<RoleRequestFormPage />} />
                    <Route path="/role-requests/:requestId" element={<RoleRequestDetailPage />} />
                    <Route path="/pets/with/:characterId" element={<PetWithPage />} />
                    <Route path="/characters/:characterId/model" element={<CharacterModelPage />} />
                    <Route
                      path="/characters/:characterId/model/:scenario"
                      element={<CharacterScenarioPickerPage />}
                    />
                    <Route path="/settings/about" element={<AboutPage />} />
                    <Route path="/settings/announcements" element={<AnnouncementsPage />} />
                    <Route path="/settings/release-notes" element={<ReleaseNotesPage />} />
                    <Route path="/contacts" element={<ContactsPage />} />
                    <Route path="/discover" element={<DiscoverPage />} />
                    <Route path="/characters/:characterId" element={<CharacterPage />} />
                    <Route path="*" element={<Navigate to="/me" replace />} />
                  </Routes>
                </RouteBoundary>
              );
              return miniApp ? (
                <MiniAppFrame key={miniApp.id} app={miniApp}>
                  {routes}
                </MiniAppFrame>
              ) : (
                routes
              );
            })()}
          </RouteMotion>
          {showTabs && <TabBar hidden={false} />}
          {!firstProfile && !onboarding && (
            <PermissionsOnboarding onActiveChange={setPermissionPromptActive} />
          )}
          {!onboarding && showTabs && phone.notice && (
            <PhoneNotice session={auth.session} deadline={phone.notice} />
          )}
          {!firstProfile && <ReleaseCenter />}
          {!firstProfile && <RecapAutoShow />}
          <ToastHost />
          <SnackbarHost />
          {!firstProfile && !onboarding && (
            <EcologyInsufficientNotice
              userId={auth.session.user.userId}
              sessionId={auth.session.session.sessionId}
            />
          )}
        </div>
      </OnboardingGuideProvider>
    </SessionProviders>
  );
}
function SessionProviders({ children }: PropsWithChildren) {
  return (
    <CallProvider>
      <AchievementWatcher>{children}</AchievementWatcher>
    </CallProvider>
  );
}
export function App() {
  return (
    <AuthProvider>
      <AuthenticatedApp />
    </AuthProvider>
  );
}
function AuthenticatedApp() {
  const { session } = useAuth();
  const phone = usePhonePolicy(session);
  const chatSuspended = phone.required || phone.checking;
  // U8：启动页（index.html 里的绿色启动层）显示期间跑登录恢复与预加载，结束后卸载，不再订阅聊天状态。
  const [booting, setBooting] = useState(true);
  const bootDone = useCallback(() => setBooting(false), []);
  return (
    <ChatProvider suspended={chatSuspended}>
      <Shell phone={phone} />
      {booting && (
        <BootSplash onDone={bootDone} chatSuspended={chatSuspended} checking={phone.checking} />
      )}
    </ChatProvider>
  );
}
