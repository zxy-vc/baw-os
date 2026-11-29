# Alta de aprobadores de Discord

La lista se configura por organización. Mientras esté vacía, los botones de
Discord rechazan las aprobaciones y denegaciones. Para resolver solicitudes
desde la app, abre **Agents** (`/agents`) en **Modo Agent** y usa **Approval Queue**.

Después del merge, Fran aplica la migración
`20261129020000_discord_approvers.sql` mediante el proceso habitual de Supabase.
Luego registra su cuenta desde el SQL Editor con permisos de administración.

1. En Discord, activa **Modo desarrollador** en **Ajustes de usuario → Avanzado**.
   En el menú de tu perfil, elige **Copiar ID de usuario**.
2. Sustituye `UUID_DE_LA_ORG` por el UUID de la organización dueña de las
   solicitudes y `ID_DE_USUARIO_DISCORD` por el ID copiado. Conserva las comillas
   para guardar el ID de Discord como texto.

```sql
INSERT INTO public.discord_approvers (org_id, discord_user_id)
VALUES ('UUID_DE_LA_ORG'::uuid, 'ID_DE_USUARIO_DISCORD')
ON CONFLICT (org_id, discord_user_id) DO NOTHING;
```

Para retirar el permiso, borra el par correspondiente en el mismo SQL Editor.
La columna `public.agent_approvals.resolved_by_discord_user` conserva el ID de
Discord que resolvió cada solicitud.
