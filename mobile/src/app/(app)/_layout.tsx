import { Tabs, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { ScrollView, Text, View, useWindowDimensions } from 'react-native';

import { useAuth } from '@/auth/AuthContext';
import { useBusiness } from '@/business/BusinessContext';
import { AppTabBar } from '@/components/app-tab-bar';
import { BusinessSwitcher } from '@/components/business-switcher';
import { LoadingScreen, Screen, ScreenTitle } from '@/components/ui';
import { WorkspaceInactiveScreen } from '@/components/workspace-inactive';
import { useTheme } from '@/lib/theme';
import { PendingCaptureRecovery } from '@/components/pending-capture-recovery';
import { CardSyncRunner } from '@/components/card-sync-runner';

/**
 * Shown after every sign-in when the account has several businesses (the
 * stored choice is wiped on logout). Scrolls for agencies with many
 * workspaces; on tablets the list is centred at a readable width.
 */
function SelectBusinessScreen() {
  const { width } = useWindowDimensions();
  const { businesses } = useBusiness();
  const wide = width >= 700;
  return (
    <Screen safeBottom>
      <ScrollView
        contentContainerStyle={{
          paddingBottom: 32,
          width: '100%',
          maxWidth: wide ? 560 : undefined,
          alignSelf: 'center',
          paddingTop: wide ? 32 : 0,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <ScreenTitle>Choose a workspace</ScreenTitle>
        <View className="px-5 pb-4">
          <Text className="font-sans text-sm leading-5 text-zinc-400">
            You have {businesses.length} workspaces. Pick the one you want to open — you can switch anytime from
            the More tab.
          </Text>
        </View>
        <View className="px-5">
          <BusinessSwitcher mode="picker" />
        </View>
      </ScrollView>
    </Screen>
  );
}

export default function AppLayout() {
  const { isAuthenticated } = useAuth();
  const { isLoading, needsSelection, needsOnboarding, workspaceLocked } = useBusiness();
  const t = useTheme();
  const router = useRouter();

  // Imperative redirect (not a declarative <Redirect>) — mirrors
  // (auth)/_layout.tsx: avoids mounting <Redirect> (whose internal
  // useFocusEffect wants a stable navigator/focus context) at the exact
  // moment this layout would otherwise be swapping its own navigator out.
  useEffect(() => {
    if (!isAuthenticated) {
      router.replace('/login');
      return;
    }
    // Hard gate: an account with onboarding still to finish (no workspace, or
    // an incomplete post-payment intake) can't reach the tabs — same as the
    // web proxy.ts behaviour.
    if (!isLoading && needsOnboarding) router.replace('/onboarding');
  }, [isAuthenticated, isLoading, needsOnboarding, router]);

  if (!isAuthenticated) return <LoadingScreen />;
  if (isLoading) return <LoadingScreen />;
  if (needsOnboarding) return <LoadingScreen />;
  if (needsSelection) return <SelectBusinessScreen />;
  // Unpaid workspace (no plan, no trial): no tabs, no intake — same as the
  // web, which only lets a paid or trial workspace in.
  if (workspaceLocked) return <WorkspaceInactiveScreen />;

  return (
    <>
    {/* Sends visiting cards captured offline / in quick mode (lib/cardQueue.ts). */}
    <CardSyncRunner />
    <Tabs
      // Android back returns to the previously visited tab/screen instead of
      // always jumping to the first tab.
      backBehavior="history"
      // Custom tab bar — see components/app-tab-bar.tsx for why: the
      // built-in tabBarIcon rendering path rendered an empty pill with no
      // visible icon glyph on real devices.
      tabBar={(props) => <AppTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: t.bg },
      }}
    >
      {/* Flat 5-tab layout: Home · Performance · Posts · Reviews · CRM.
          Posts contains Posts and Photos. Reviews contains Current reviews
          and Review Requests. The old Media tab redirects to Reviews. */}
      <Tabs.Screen name="dashboard" options={{ title: 'Home' }} />
      <Tabs.Screen name="performance" options={{ title: 'Performance' }} />
      <Tabs.Screen name="posts" options={{ title: 'Posts' }} />
      <Tabs.Screen name="reviews" options={{ title: 'Reviews' }} />
      <Tabs.Screen name="leads" options={{ title: 'CRM' }} />
      {/* Hidden sections — reachable from the header (gear/More) and in-app
          links. `photos` stays registered so /photos and /photos/all deep
          links keep working; the Photos UI also renders under Posts. */}
      <Tabs.Screen name="gbp" options={{ href: null }} />
      <Tabs.Screen name="profile-optimization" options={{ href: null }} />
      <Tabs.Screen name="photos" options={{ href: null }} />
      <Tabs.Screen name="media" options={{ href: null }} />
      <Tabs.Screen name="audit" options={{ href: null }} />
      <Tabs.Screen name="inbox" options={{ href: null }} />
      <Tabs.Screen name="more" options={{ href: null }} />
      <Tabs.Screen name="content" options={{ href: null }} />
      <Tabs.Screen name="scheduler" options={{ href: null }} />
      <Tabs.Screen name="whatsapp" options={{ href: null }} />
      <Tabs.Screen name="settings" options={{ href: null }} />
      <Tabs.Screen name="review-settings" options={{ href: null }} />
      <Tabs.Screen name="billing" options={{ href: null }} />
      <Tabs.Screen name="profile" options={{ href: null }} />
      <Tabs.Screen name="notifications" options={{ href: null }} />
      <Tabs.Screen name="refer" options={{ href: null }} />
    </Tabs>
    {/* Android: collects a photo/video taken in the app camera if the system
        closed the app meanwhile (otherwise the capture was silently lost). */}
    <PendingCaptureRecovery />
    </>
  );
}
