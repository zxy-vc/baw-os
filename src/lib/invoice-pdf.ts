// BaW OS — Respuesta de PDF de factura (compartida)
// La usan la ruta con sesión (/api/invoices/[id]/pdf) y la pública del portal
// del inquilino (/api/tenant/[token]/invoices/[id]/pdf). Cada ruta resuelve su
// propia autorización y le pasa aquí la fila de la factura ya validada.
import { NextResponse } from 'next/server'
import { downloadInvoice } from '@/lib/facturapi'

export async function invoicePdfResponse(
  invoice: { facturapi_id: string | null },
  invoiceId: string,
  extraHeaders: Record<string, string> = {}
): Promise<NextResponse> {
  if (!invoice.facturapi_id || invoice.facturapi_id.startsWith('mock_')) {
    return NextResponse.json(
      { error: 'No disponible en modo prueba' },
      { status: 404, headers: extraHeaders }
    )
  }

  const fail = () =>
    NextResponse.json(
      { error: 'Error descargando PDF' },
      { status: 502, headers: extraHeaders }
    )

  try {
    const res = await downloadInvoice(invoice.facturapi_id, 'pdf')
    if (!res) return fail()
    const body = await res.arrayBuffer()
    return new NextResponse(body, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="factura-${invoiceId}.pdf"`,
        ...extraHeaders,
      },
    })
  } catch {
    return fail()
  }
}
