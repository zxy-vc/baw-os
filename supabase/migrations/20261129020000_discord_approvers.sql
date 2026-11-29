BEGIN;

CREATE TABLE public.discord_approvers (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  discord_user_id text NOT NULL CHECK (discord_user_id ~ '^[1-9][0-9]{0,19}$'),
  PRIMARY KEY (org_id, discord_user_id)
);

ALTER TABLE public.discord_approvers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.discord_approvers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.discord_approvers TO authenticated, service_role;

CREATE POLICY discord_approvers_select_org_admin ON public.discord_approvers
  FOR SELECT TO authenticated
  USING (public.user_is_org_admin(auth.uid(), org_id));

COMMIT;
