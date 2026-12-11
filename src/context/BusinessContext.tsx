"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";

interface Business {
  _id: string;
  name: string;
  category?: string;
  address?: string;
  city?: string;
  state?: string;
  userDefinedCategory?: string;
  googlePlaceId?: string;
  /** Pre-connection Google place id (from onboarding search) — review link fallback. */
  placeId?: string;
  organizationId: string;
  googleConnected: boolean;
  keywords?: string[];
  subscriptionStatus?: string;
  /** Weekly content autopilot anchor — see lib/contentAutopilot.ts. Unset means autopilot hasn't started for this workspace yet. */
  autopilotNextRunAt?: string;
  whatsappConfig?: {
    isConnected: boolean;
    businessPhone?: string;
  };
  location?: {
    type: string;
    coordinates: number[];
  };
  website?: string;
  phone?: string;
  /** Products this workspace shows — see lib/wa/products.ts. Unset = GBP only. */
  productLines?: ('gbp' | 'whatsapp')[];
  /** WhatsApp Marketing package access (separate from the GBP plan). */
  whatsappProduct?: { status?: string; accessUntil?: string | null };
}

interface BusinessContextType {
  businesses: Business[];
  activeBusiness: Business | null;
  loading: boolean;
  switchBusiness: (businessId: string) => Promise<void>;
  refreshBusinesses: () => Promise<void>;
}

const BusinessContext = createContext<BusinessContextType | undefined>(undefined);

export function BusinessProvider({
  children,
  adminScope = false,
}: {
  children: React.ReactNode;
  /** SUPER_ADMIN-only: list every customer's business, not just the caller's
   *  own. Used by src/app/admin/whatsapp-agent/page.tsx to let an admin pick
   *  which customer's WhatsApp inbox to view — server-side enforces the role
   *  check regardless of this flag (see /api/business/all). */
  adminScope?: boolean;
}) {
  const router = useRouter();

  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [activeBusiness, setActiveBusiness] = useState<Business | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchBusinesses = useCallback(async () => {
    try {
      const res = await fetch(adminScope ? '/api/business/all?scope=all' : '/api/business/all');
      const json = await res.json();
      if (json.success && json.businesses && json.businesses.length > 0) {
        setBusinesses(json.businesses);
        const activeId = json.activeBusinessId || json.businesses[0]._id;
        const active = json.businesses.find((b: any) => b._id === activeId) || json.businesses[0];
        setActiveBusiness(active);
      } else {
        setBusinesses([]);
        setActiveBusiness(null);
      }
    } catch (err) {
      console.error("Failed to load business context", err);
      setBusinesses([]);
      setActiveBusiness(null);
    } finally {
      setLoading(false);
    }
  }, [adminScope]);

  useEffect(() => {
    fetchBusinesses();
  }, [fetchBusinesses]);

  const switchBusiness = async (businessId: string) => {
    try {
      const res = await fetch('/api/business/all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId }),
      });
      if (res.ok) {
        const selected = businesses.find(b => b._id === businessId);
        if (selected) {
          setActiveBusiness(selected);
          router.refresh();
        }
      }
    } catch (err) {
      console.error('Failed to switch business', err);
    }
  };

  // Call this after adding a new workspace so the list and active state refresh.
  const refreshBusinesses = useCallback(async () => {
    setLoading(true);
    await fetchBusinesses();
  }, [fetchBusinesses]);

  return (
    <BusinessContext.Provider value={{ businesses, activeBusiness, loading, switchBusiness, refreshBusinesses }}>
      {children}
    </BusinessContext.Provider>
  );
}

export function useBusiness() {
  const context = useContext(BusinessContext);
  if (context === undefined) {
    throw new Error("useBusiness must be used within a BusinessProvider");
  }
  return context;
}
