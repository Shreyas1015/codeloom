import { useSearch } from "@tanstack/react-router";
import { ReviewScreen } from "@/screens/review/ReviewScreen";

/** Review (`/review`): the start page in a hosted PR snapshot — the PR's story (Overview, APIs, Database,
 * Before deploying; search `tab` = the open tab, `api` = the open API) when the snapshot carries one, else the
 * impact of this PR (counts, affected journeys, changed files, and each changed stop's code). Reached only once
 * `isSnapshot()` is true (router.tsx redirects "/review" to "/" outside a snapshot, the same pairing as "/" and
 * "/progress" redirecting here once a snapshot is detected). */
export function ReviewRoute() {
  const { tab, api } = useSearch({ from: "/review" });
  return <ReviewScreen tab={tab} api={api} />;
}
