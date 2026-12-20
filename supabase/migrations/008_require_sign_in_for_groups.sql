-- Group invitations now use group_by_invite_code(), which requires auth.uid().
revoke execute on function public.public_invite_preview(text, text)
  from public, anon, authenticated;

-- The Data API also exposes table URLs directly. Signed-in callers still use
-- the existing row-level policies for owners and members.
revoke all on table public.groups, public.members from public, anon;
revoke all on table public.invite_lookup_attempts from public, anon, authenticated;
