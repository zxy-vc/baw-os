-- #190 · La purga de idempotency_keys no borra reservas «en curso»
-- ============================================================================
-- La idempotencia v1 reserva el Idempotency-Key ANTES del efecto con un
-- marcador response_status = 102 («en curso»). Si la llamada terminó en 5xx
-- después de intentar el efecto, o la función murió a media ejecución, no se
-- sabe si el efecto ocurrió: el marcador se queda para que la misma clave
-- responda 409 y nunca re-ejecute (semántica «a lo más una vez»).
--
-- purge_expired_idempotency() (20260503133017) borraba TODA fila vencida,
-- incluidas esas reservas inciertas, y con eso la clave volvía a ejecutar. Hoy
-- ningún cron la llama, pero se deja correcta: solo purga filas TERMINADAS.
-- Las inciertas se revisan a mano (docs/audits/190-182-ejecuciones-inciertas.sql).
--
-- Solo reemplaza el cuerpo de la función (misma firma, mismos GRANT/REVOKE de
-- 20260503133055). No toca tablas ni datos. Idempotente.
-- ⚠️ NO EJECUTADA en prod. La corre Fran a mano después del merge.
-- Rollback: volver a crear la función con
--   DELETE FROM public.idempotency_keys WHERE expires_at < now();
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.purge_expired_idempotency()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted INT;
BEGIN
  DELETE FROM public.idempotency_keys
   WHERE expires_at < now()
     AND response_status <> 102;  -- 102 = reserva en curso (efecto incierto)
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;

COMMENT ON FUNCTION public.purge_expired_idempotency() IS
  '#190: purga claves de idempotencia vencidas y TERMINADAS; nunca reservas en curso (102).';

COMMIT;
