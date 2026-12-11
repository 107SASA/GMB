import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { Linking, Pressable, RefreshControl, ScrollView, Share, Text, View } from 'react-native';

import { getApiErrorMessage } from '@/api/client';
import { fetchReferralSummary, type ReferralHistoryRow } from '@/api/endpoints/referral';
import { useBusiness } from '@/business/BusinessContext';
import { Card, EmptyState, Screen, ScreenTitle, SectionLabel, Skeleton, useInfoSheet } from '@/components/ui';
import { getSupportWhatsAppLink } from '@/lib/support';
import { useTheme } from '@/lib/theme';

/**
 * Refer & Earn — the app's copy of the website's Dashboard → Refer & Earn.
 * Owner only (the server refuses staff). Open on free workspaces too: free
 * customers refer and earn credit like anyone else. Store compliance: no
 * link to web pricing/checkout — using credit goes through the team on
 * WhatsApp, like plan changes on the Billing screen.
 */

const monthsLabel = (n: number) => `${n} ${Math.abs(n) === 1 ? 'month' : 'months'}`;

function fmt(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function rowTitle(r: ReferralHistoryRow): string {
  if (r.kind === 'used') return `Used for ${r.businessName || 'your workspace'}`;
  if (r.kind === 'admin') return r.months > 0 ? 'Added by Growwmatics team' : 'Adjusted by Growwmatics team';
  return r.referredName || 'Referral';
}

function rowDetail(r: ReferralHistoryRow): string {
  if (r.kind === 'used') {
    if (r.waitingForAutopay) return `${fmt(r.createdAt)} · held while autopay is set up`;
    const by =
      r.startedBy === 'admin'
        ? ' · started by Growwmatics team'
        : r.startedBy === 'checkout'
          ? ' · then your plan starts'
          : r.startedBy === 'auto'
            ? ' · opened when your plan ended'
            : '';
    return `${fmt(r.createdAt)} · free until ${fmt(r.accessUntil)}${by}`;
  }
  if (r.kind === 'admin') return [fmt(r.createdAt), r.reason].filter(Boolean).join(' · ');
  return r.status === 'earned' ? `Subscribed · ${fmt(r.earnedAt)}` : `Joined ${fmt(r.joinedAt)} · credit unlocks when they subscribe`;
}

export default function ReferScreen() {
  const { activeBusinessId } = useBusiness();
  const t = useTheme();
  const info = useInfoSheet();
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);

  const summary = useQuery({
    queryKey: ['referral', activeBusinessId],
    queryFn: fetchReferralSummary,
    retry: (count, err) => !(isAxiosError(err) && err.response?.status === 403) && count < 2,
  });

  const base = process.env.EXPO_PUBLIC_API_URL ?? '';
  const data = summary.data;
  const link = data ? `${base}${data.linkPath}?to=/free-report` : '';
  const shareText = data
    ? `I use Growwmatics AI to get more Google reviews and rank higher on Google Maps. Get your free business report here: ${link}`
    : '';

  async function copy(what: 'link' | 'code') {
    if (!data) return;
    await Clipboard.setStringAsync(what === 'link' ? link : data.code);
    void Haptics.selectionAsync();
    setCopied(what);
    setTimeout(() => setCopied(null), 2000);
  }

  function chatWithUs() {
    const wa = getSupportWhatsAppLink();
    if (!wa) {
      info.show('Contact us', 'Reach us at support@growwmatics.com to use your free months.');
      return;
    }
    Linking.openURL(wa).catch(() =>
      info.show('Could not open WhatsApp', 'Make sure WhatsApp is installed, then try again — or reach us at support@growwmatics.com.')
    );
  }

  const ownerOnly = isAxiosError(summary.error) && summary.error.response?.status === 403;
  const ws = data?.workspace ?? null;
  const statusText = !ws
    ? null
    : ws.autopayStartsAt
      ? `Free until ${fmt(ws.autopayStartsAt)}, then your plan starts with the autopay you set up.${data!.balanceMonths > 0 ? ' Your credit stays saved.' : ''}`
      : ws.creditAccessUntil
        ? `Free month active — everything is unlocked until ${fmt(ws.creditAccessUntil)}.`
        : ws.paying
          ? 'You are on a paid plan. Your credit is saved — if your plan ends without renewing, it opens free months automatically.'
          : data!.balanceMonths > 0
            ? 'Use your credit when you subscribe: autopay is set up and nothing is charged until your free months end.'
            : 'Earn credit by referring businesses, then use it for free months when you subscribe.';
  const canUse = !!ws && !ws.paying && !ws.autopayStartsAt && data!.balanceMonths > 0;

  const pill = (active: boolean) => ({
    flex: 1,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    gap: 6,
    borderRadius: 999,
    paddingVertical: 12,
    ...(active ? { backgroundColor: t.brand } : { borderWidth: 1, borderColor: t.border }),
  });

  return (
    <Screen>
      <ScreenTitle>Refer &amp; Earn</ScreenTitle>
      <ScrollView
        contentContainerClassName="px-5 pb-10"
        refreshControl={<RefreshControl refreshing={summary.isRefetching} onRefresh={() => void summary.refetch()} tintColor={t.brandBright} />}
      >
        <Text className="px-1 font-sans text-sm leading-5 text-zinc-400">
          Share your link with other business owners. When a business you referred subscribes, you get 1 month free credit.
        </Text>

        {summary.isLoading && (
          <View className="mt-5 gap-3">
            <Skeleton className="h-24" />
            <Skeleton className="h-32" />
          </View>
        )}

        {ownerOnly && (
          <EmptyState title="Owner only" hint="Only the business owner can see Refer & Earn." />
        )}
        {summary.isError && !ownerOnly && (
          <EmptyState title="Couldn't load Refer & Earn" hint={getApiErrorMessage(summary.error, 'Please try again.')} />
        )}

        {data && (
          <>
            <View className="mt-5 flex-row gap-3">
              <Card className="flex-1">
                <View className="mb-1 flex-row items-center gap-1.5">
                  <Ionicons name="gift" size={14} color={t.brandBright} />
                  <Text className="font-sans-bold text-[11px] uppercase tracking-[0.6px] text-zinc-500">Your credit</Text>
                </View>
                <Text className="font-display-bold text-2xl text-white">{monthsLabel(data.balanceMonths)}</Text>
              </Card>
              <Card className="flex-1">
                <Text className="mb-1 font-sans-bold text-[11px] uppercase tracking-[0.6px] text-zinc-500">Joined / paid</Text>
                <Text className="font-display-bold text-2xl text-white">
                  {data.joined} / {data.paid}
                </Text>
              </Card>
            </View>

            {ws && statusText && (
              <Card className="mt-3">
                <Text className="font-sans-bold text-sm text-white">{ws.name}</Text>
                <Text className="mt-1 font-sans text-sm leading-5 text-zinc-400">{statusText}</Text>
                {canUse && (
                  <Pressable onPress={chatWithUs} style={[pill(true), { marginTop: 12 }]}>
                    <Ionicons name="logo-whatsapp" size={15} color="#ffffff" />
                    <Text className="font-sans-bold text-sm text-on-brand">Use my free {monthsLabel(data.balanceMonths)} — chat with us</Text>
                  </Pressable>
                )}
              </Card>
            )}

            <SectionLabel>Your referral link</SectionLabel>
            <Card>
              <Text selectable className="font-sans text-sm text-zinc-300" numberOfLines={2}>
                {link}
              </Text>
              <View className="mt-3 flex-row gap-3">
                <Pressable onPress={() => void copy('link')} style={pill(true)}>
                  <Ionicons name={copied === 'link' ? 'checkmark' : 'copy-outline'} size={15} color="#ffffff" />
                  <Text className="font-sans-bold text-sm text-on-brand">{copied === 'link' ? 'Copied' : 'Copy link'}</Text>
                </Pressable>
                <Pressable onPress={() => void Share.share({ message: shareText })} style={pill(false)}>
                  <Ionicons name="share-social-outline" size={15} color={t.text} />
                  <Text className="font-sans-bold text-sm text-white">Share</Text>
                </Pressable>
              </View>
              <Pressable onPress={() => void copy('code')} style={{ marginTop: 12, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text className="font-sans text-sm text-zinc-400">Your code:</Text>
                <Text className="font-sans-bold text-sm text-white">{data.code}</Text>
                <Ionicons name={copied === 'code' ? 'checkmark' : 'copy-outline'} size={13} color={t.textFaint} />
              </Pressable>
            </Card>

            <SectionLabel>History</SectionLabel>
            <View className="overflow-hidden rounded-card border border-surface-border bg-surface-raised">
              {data.history.length === 0 ? (
                <Text className="p-4 font-sans text-sm text-zinc-400">No referrals yet. Share your link to get started.</Text>
              ) : (
                data.history.map((r, i) => {
                  const pending = r.status === 'pending' && !r.waitingForAutopay;
                  return (
                    <View
                      key={r.id}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: t.border }}
                    >
                      <View className="flex-1">
                        <Text className="font-sans-semibold text-sm text-white" numberOfLines={1}>
                          {rowTitle(r)}
                        </Text>
                        <Text className="mt-0.5 font-sans text-xs text-zinc-400">{rowDetail(r)}</Text>
                      </View>
                      <Text className={`font-sans-bold text-sm ${pending ? 'text-zinc-400' : r.months > 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {pending ? 'Pending' : `${r.months > 0 ? '+' : ''}${monthsLabel(r.months)}`}
                      </Text>
                    </View>
                  );
                })
              )}
            </View>
          </>
        )}
      </ScrollView>
      {info.node}
    </Screen>
  );
}
