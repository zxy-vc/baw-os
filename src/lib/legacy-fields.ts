// BaW OS — Listas blancas de campos de los endpoints legacy (BAW-2, issue #72)
//
// Antes estos endpoints hacían `insert({ ...body, org_id })` o `update(body)`:
// el caller podía fijar cualquier columna (id, timestamps, archived_at, FKs sin
// validar…). Ahora cada escritura acepta solo los campos de su lista; uno fuera
// de ella responde 400 nombrándolo (ver `pickAllowedFields`).
//
// Criterio de cada lista: datos descriptivos y operativos de la entidad. Quedan
// FUERA a propósito:
//  - identidad y tenant: id, org_id / organization_id;
//  - timestamps que pone la base: created_at, updated_at;
//  - archived_at: el archivado va por /api/lifecycle (owner/admin);
//  - atribución y estado que escribe el sistema: created_by_agent_id,
//    signature_status, mifiel_document_id, stripe_*, guest_token, hold_*…;
//  - de la ficha pública de la unidad: la bandera de publicación, las tarifas y
//    los textos e imagen públicos (slug, public_*, hero_url, *_rate_mxn,
//    cleaning_fee_mxn, max_guests, min_nights, is_publicly_bookable). Se editan
//    desde su propia UI.
//    OJO: `type`, `amenities` y `building_id` SÍ se aceptan (son inventario),
//    y la ficha pública también los muestra o deriva de ellos. Quien edita una
//    unidad publicada por esta API cambia esos datos en la ficha.
//  - vínculos que estas rutas no validan y por eso no aceptan:
//    expenses.provider_id, incidents.provider_id, reservations.occupant_id
//    (en el PATCH) y contracts.engagement_id. Existen en el esquema; si una
//    integración los necesita hay que agregarlos CON su validación de org.
// Las FKs que sí se aceptan se validan contra la org en cada ruta.

export const UNIT_FIELDS = [
  'number',
  'floor',
  'type',
  'status',
  'area_m2',
  'bedrooms',
  'bathrooms',
  'amenities',
  'notes',
  'title',
  'description_short',
  'description_long',
  'building_id',
  'parking_included',
] as const

export const CONTRACT_FIELDS = [
  'unit_id',
  'occupant_id',
  'payer_occupant_id',
  'start_date',
  'end_date',
  'monthly_amount',
  'deposit_amount',
  'deposit_paid',
  'payment_day',
  'status',
  'contract_url',
  'notes',
  'aval',
  'curp_arrendatario',
  'domicilio_arrendatario',
  'drive_folder_url',
  'rent_type',
  'billing_start_date',
] as const

export const OCCUPANT_FIELDS = [
  'name',
  'phone',
  'email',
  'type',
  'kind',
  'notes',
  'id_type',
  'id_number',
  'rfc',
  'razon_social',
  'regimen_fiscal',
  'cp_fiscal',
  'email_factura',
  'requiere_factura',
] as const

// `payment_status` y `amount_paid` solo se aceptan en reservas SIN checkout de
// Stripe (ver updateReservationInOrg, #195).
export const RESERVATION_FIELDS = [
  'unit_id',
  'guest_name',
  'guest_phone',
  'guest_email',
  'check_in',
  'check_out',
  'mode',
  'rooms_count',
  'beds_count',
  'guests_count',
  'price_per_night',
  'total_price',
  'status',
  'payment_status',
  'amount_paid',
  'notes',
  'check_in_code',
  'wifi_name',
  'wifi_password',
  'house_rules',
  'check_in_instructions',
] as const

export const INCIDENT_FIELDS = [
  'unit_id',
  'reported_by',
  'title',
  'description',
  'status',
  'priority',
  'assigned_to',
  'assigned_phone',
  'estimated_cost',
  'actual_cost',
  'resolved_at',
  'notes',
] as const

export const EXPENSE_FIELDS = [
  'category',
  'scope',
  'unit_id',
  'amount',
  'expense_date',
  'provider',
  'reference',
  'notes',
] as const

export const ANCILLARY_ASSET_FIELDS = ['building_id', 'kind', 'label', 'ownership', 'status', 'notes'] as const

export const ANCILLARY_CHARGE_FIELDS = [
  'contract_id',
  'asset_id',
  'building_id',
  'unit_id',
  'kind',
  'description',
  'amount',
  'cadence',
  'billing_day',
  'quantity',
  'effective_from',
  'effective_to',
  'status',
  'notes',
] as const
