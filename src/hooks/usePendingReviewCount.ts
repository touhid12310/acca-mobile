import { useQuery } from "@tanstack/react-query";

import transactionService from "../services/transactionService";
import { useAuth } from "../contexts/AuthContext";

// Drafts waiting in Activity → Pending. The tab bar badge and the Pending pill
// share this one cached query, so they always show the same number.
export function usePendingReviewCount(): number {
  const { isAuthenticated } = useAuth();
  const { data = 0 } = useQuery({
    queryKey: ["transactions", "pending_review", "count"],
    queryFn: async () => {
      const res = await transactionService.getAll({
        status: "pending_review",
        per_page: 1,
      } as any);
      const payload = res?.data as any;
      return Number(payload?.data?.total ?? payload?.total ?? 0);
    },
    enabled: isAuthenticated,
    refetchInterval: 15000,
  });
  return data;
}

/** 1–99 as is, more than that as "99+". */
export function badgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}
