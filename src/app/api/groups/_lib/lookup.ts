import type { SupabaseClient } from "@supabase/supabase-js";
import { cleanOwnerTeaser, type GroupPreview } from "@/lib/supabase/groups";

export type LookupResult =
  | { ok: true; group: GroupPreview }
  | { ok: false; status: 401 | 404 | 429 | 500 };

type Row = { id: string; name: string; share_teaser: boolean; owner_teaser: unknown };

/** Look up a validated code with the caller's authenticated client. */
export async function lookupByInviteCode(
  supabase: SupabaseClient,
  code: string
): Promise<LookupResult> {
  const { data, error } = await supabase.rpc("group_by_invite_code", { code });
  if (error) {
    if (error.code === "PT429" || error.message?.includes("rate_limited")) return { ok: false, status: 429 };
    if (error.code === "PT401" || error.message?.includes("sign_in_required")) return { ok: false, status: 401 };
    return { ok: false, status: 500 };
  }
  const row = (Array.isArray(data) ? data[0] : data) as Row | undefined;
  if (!row) return { ok: false, status: 404 };
  return {
    ok: true,
    group: {
      id: row.id,
      name: row.name,
      invite_code: code,
      owner_teaser: row.share_teaser === true ? cleanOwnerTeaser(row.owner_teaser) : null,
      preview: true,
    },
  };
}
