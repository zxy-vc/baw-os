-- BAW-809 · Fase C · Foto de prod (SOLO LECTURA)
-- Qué hace: devuelve UNA celda JSON con el estado actual del 809 en BaW OS:
--   si la Fase B (BAW-18) se aplicó, unidades, contratos, ocupantes, cargos desde
--   oct-2026 y reservas desde nov-2026. No escribe nada.
-- Cómo: Supabase → SQL Editor (proyecto zlcgxmllaeweypyodvzk) → pegar completo → Run
--   → copiar la celda «foto» y pegarla en el hilo.
-- Datos personales: solo nombre del ocupante; sin teléfono, correo ni identificación.
SELECT jsonb_pretty(jsonb_build_object(
  'generado', now(),
  'orgs', (SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name)) FROM public.organizations),
  'fase_b_aplicada', (SELECT jsonb_agg(jsonb_build_object('at', created_at, 'run', metadata->>'run_id'))
                        FROM public.audit_log WHERE action = 'baw18.fase_b.lote'),
  'migraciones', (SELECT count(*) FROM supabase_migrations.schema_migrations),
  'unidades', (SELECT jsonb_agg(jsonb_build_object(
                  'u', u.number, 'tipo', u.type, 'status', u.status,
                  'archivada', u.archived_at IS NOT NULL) ORDER BY u.number)
                 FROM public.units u),
  'contratos', (SELECT jsonb_agg(jsonb_build_object(
                  'u', u.number, 'ocupante', o.name, 'status', c.status, 'tipo', c.rent_type,
                  'inicio', c.start_date, 'fin', c.end_date, 'cobra_desde', c.billing_start_date,
                  'renta', c.monthly_amount, 'dia', c.payment_day,
                  'archivado', c.archived_at IS NOT NULL, 'id', c.id) ORDER BY u.number, c.start_date)
                 FROM public.contracts c
                 LEFT JOIN public.units u ON u.id = c.unit_id
                 LEFT JOIN public.occupants o ON o.id = c.occupant_id),
  'cargos_desde_oct', (SELECT jsonb_agg(jsonb_build_object(
                  'u', u.number, 'vence', p.due_date, 'status', p.status,
                  'monto', p.amount, 'pagado', p.amount_paid, 'mora', p.late_fee_amount,
                  'ref', p.reference) ORDER BY u.number, p.due_date)
                 FROM public.payments p
                 LEFT JOIN public.contracts c ON c.id = p.contract_id
                 LEFT JOIN public.units u ON u.id = c.unit_id
                 WHERE p.due_date >= DATE '2026-10-01'),
  'reservas_desde_nov', (SELECT jsonb_agg(jsonb_build_object(
                  'u', u.number, 'entra', r.check_in, 'sale', r.check_out, 'status', r.status,
                  'canal', r.source, 'total', r.total_amount) ORDER BY u.number, r.check_in)
                 FROM public.reservations r JOIN public.units u ON u.id = r.unit_id
                 WHERE r.check_out >= DATE '2026-11-01')
)) AS foto;
