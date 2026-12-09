import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, createRoute, createRouter, Outlet, redirect, type RouterHistory } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { SessionError } from "@/api/client";
import { useMapEvents } from "@/api/events";
import { useOverview, useProgress, useViews } from "@/api/queries";
import { getSnapshot, isSnapshot } from "@/api/static";
import { Rail } from "@/components/shell/Rail";
import { understoodPercent } from "@/lib/progress";
import { isBlocking, MapStateScreen, StateBanners } from "@/components/shell/StateBanner";
import { SnapshotBanner } from "@/components/shell/SnapshotBanner";
import { HomeRoute } from "@/routes/index";
import { JourneyRoute } from "@/routes/journey";
import { MapRoute } from "@/routes/map";
import { ProgressRoute } from "@/routes/progress";
import { ReviewRoute } from "@/routes/review";
import { TourRoute } from "@/routes/tour";
import { ViewRoute } from "@/routes/views";
import { isPhase } from "@/screens/tour/model";
import type { TourPhase } from "@/api/types";

export interface RouterContext {
  queryClient: QueryClient;
}

/** True once any request came back 401. Sticky: a lost session never comes back without a new link. */
function useSessionExpired(): boolean {
  const queryClient = useQueryClient();
  const [expired, setExpired] = useState(() => queryClient.getQueryCache().getAll().some((q) => q.state.error instanceof SessionError));
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.query.state.error instanceof SessionError) setExpired(true);
      }),
    [queryClient],
  );
  return expired;
}

/** The shell: viridian rail on the left, the screen on the gallery-white ground. A blocking state (session
 * expired, not indexed, no workspace, bad data) replaces the screen; quiet banners sit above it. */
function Shell() {
  const { data, error } = useOverview();
  const progress = useProgress();
  const views = useViews();
  const { paused } = useMapEvents();
  const expired = useSessionExpired();
  const blocking = expired ? new SessionError() : isBlocking(error) ? error : undefined;
  // Once a screen has been shown, a blocking state that replaces it takes focus (its heading), so keyboard
  // and screen-reader users are not left on an element that just disappeared. On first load it does not.
  const screenShown = useRef(false);
  const focusState = !!blocking && screenShown.current;
  useEffect(() => {
    if (!blocking && data) screenShown.current = true;
  });
  const snapshot = getSnapshot();
  return (
    <div className="flex h-dvh min-h-0 bg-background">
      <Rail overview={data} failed={!!error} livePaused={paused} understood={progress.data ? understoodPercent(progress.data.totals.all) : undefined} views={views.data?.views} />
      <main className="flex min-w-0 flex-1 flex-col gap-5.5 overflow-y-auto px-9 py-7">
        {snapshot && <SnapshotBanner snapshot={snapshot} />}
        {blocking ? (
          <MapStateScreen error={blocking} focusOnShow={focusState} />
        ) : (
          <>
            {data && <StateBanners overview={data} />}
            <Outlet />
          </>
        )}
      </main>
    </div>
  );
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

export type JourneyTab = "lanes" | "chains" | "specs";
export interface JourneySearch {
  stop?: number;
  /** The open tab; none = Lanes. */
  tab?: JourneyTab;
}
const isJourneyTab = (v: unknown): v is JourneyTab => v === "lanes" || v === "chains" || v === "specs";
export interface TourSearch {
  phase?: TourPhase;
  stop?: number;
  /** The wanted Flow stop's line-free identity (`stopIdentity`); resolved to its current `stop` number by
   * Tour mode itself, so it lands right even when `stop` (the tour file's own order) does not match. */
  stopId?: string;
}
/** The This PR page's open tab (none = Overview) and open API (APIs tab; none = the first). */
export type ReviewTab = "overview" | "apis" | "database" | "deploy";
export interface ReviewSearch {
  tab?: ReviewTab;
  api?: string;
}
const isReviewTab = (v: unknown): v is ReviewTab => v === "overview" || v === "apis" || v === "database" || v === "deploy";
export interface MapSearch {
  repo?: string;
  dir?: string;
  node?: string;
  overlay?: string;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Shell });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  // A hosted snapshot's start page is Review (spec §7), but that is main.tsx's job (startOnReview, for a
  // bare link only): "/" itself stays Home, so the rail's Home is reachable in a snapshot too.
  component: HomeRoute,
});

const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/review",
  // Review is the hosted snapshot's start page (spec §7): there is no review data outside a snapshot
  // (useReview() would 404 forever), so a direct visit there redirects Home — the mirror of "/progress"
  // redirecting to Review once a snapshot is detected.
  beforeLoad: () => {
    if (!isSnapshot()) throw redirect({ to: "/" });
  },
  validateSearch: (s: Record<string, unknown>): ReviewSearch => {
    const api = str(s.api);
    return { ...(isReviewTab(s.tab) ? { tab: s.tab } : {}), ...(api !== undefined ? { api } : {}) };
  },
  component: ReviewRoute,
});

const journeyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/journeys/$id",
  validateSearch: (s: Record<string, unknown>): JourneySearch => {
    const stop = Number(s.stop);
    return { ...(Number.isInteger(stop) && stop >= 0 ? { stop } : {}), ...(isJourneyTab(s.tab) ? { tab: s.tab } : {}) };
  },
  component: JourneyRoute,
});

const tourRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/journeys/$id/tour",
  validateSearch: (s: Record<string, unknown>): TourSearch => {
    const stop = Number(s.stop);
    const stopId = str(s.stopId);
    return {
      ...(isPhase(s.phase) ? { phase: s.phase } : {}),
      ...(Number.isInteger(stop) && stop >= 1 ? { stop } : {}),
      ...(stopId !== undefined ? { stopId } : {}),
    };
  },
  component: TourRoute,
});

const mapRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/map",
  validateSearch: (s: Record<string, unknown>): MapSearch => {
    const out: MapSearch = {};
    for (const k of ["repo", "dir", "node", "overlay"] as const) {
      const v = str(s[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  },
  component: MapRoute,
});

const progressRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/progress",
  // A snapshot never has progress (review-maps-constraints.md) and useProgress() is disabled there, so
  // this screen would otherwise load forever: redirect to Review (spec §7).
  beforeLoad: () => {
    if (isSnapshot()) throw redirect({ to: "/review" });
  },
  component: ProgressRoute,
});

const viewRoute = createRoute({ getParentRoute: () => rootRoute, path: "/views/$id", component: ViewRoute });

export const routeTree = rootRoute.addChildren([indexRoute, journeyRoute, tourRoute, mapRoute, progressRoute, viewRoute, reviewRoute]);

export function createAppRouter({ queryClient, history }: { queryClient: QueryClient; history?: RouterHistory }) {
  return createRouter({ routeTree, context: { queryClient }, defaultPreload: false, ...(history ? { history } : {}) });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
