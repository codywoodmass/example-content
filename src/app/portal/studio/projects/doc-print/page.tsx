'use client'
import { useEffect, useState } from 'react'

const DOC = {
  bg: '#FFFFFF', text: 'rgba(0,0,0,0.75)', heading: '#111111',
  muted: 'rgba(0,0,0,0.42)', faint: 'rgba(0,0,0,0.28)', border: 'rgba(0,0,0,0.1)',
}

type PrintDoc = { label: string; html: string }

export default function ProjectDocPrintPage() {
  const [data, setData] = useState<{ projectTitle?: string; client?: string; docs: PrintDoc[] } | null>(null)

  useEffect(() => {
    try {
      const stored = localStorage.getItem('project_doc_print_data')
      if (stored) setData(JSON.parse(stored))
    } catch (e) {}
  }, [])

  useEffect(() => {
    if (data) setTimeout(() => window.print(), 800)
  }, [data])

  if (!data || !data.docs || data.docs.length === 0) return (
    <div style={{ fontFamily: 'Geist, sans-serif', padding: 40, color: '#333' }}>
      <p>No document data found. Please go back and click "Export as PDF" from the project's Brief tab.</p>
    </div>
  )

  return (
    <>
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 0; }
          body { margin: 0; }
          .doc-print-page { page-break-after: always; }
          .doc-print-page:last-child { page-break-after: auto; }
        }
        * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        .doc-print-content h1 { font-size: 24px; font-weight: 800; color: ${DOC.heading}; margin: 28px 0 10px; letter-spacing: -0.01em; }
        .doc-print-content h2 { font-size: 16px; font-weight: 700; color: ${DOC.heading}; margin: 22px 0 8px; }
        .doc-print-content h3 { font-size: 13px; font-weight: 600; color: ${DOC.text}; margin: 16px 0 5px; }
        .doc-print-content h4 { font-size: 11px; font-weight: 600; color: ${DOC.muted}; margin: 14px 0 4px; text-transform: uppercase; letter-spacing: 0.08em; }
        .doc-print-content p { margin: 4px 0; color: ${DOC.text}; line-height: 1.75; font-size: 13px; }
        .doc-print-content ul { margin: 6px 0 6px 20px; padding: 0; }
        .doc-print-content ol { margin: 6px 0 6px 20px; padding: 0; }
        .doc-print-content li { color: ${DOC.text}; line-height: 1.75; font-size: 13px; margin: 2px 0; }
        .doc-print-content hr { border: none; border-top: 1px solid ${DOC.border}; margin: 20px 0; }
        .doc-print-content b, .doc-print-content strong { color: ${DOC.heading}; font-weight: 600; }
        .doc-print-content p:empty, .doc-print-content li:empty { display: none; }
      `}</style>
      {data.docs.map((doc, i) => (
        <div key={i} className="doc-print-page" style={{ background: DOC.bg, color: DOC.text, width: '100%', maxWidth: 800, margin: '0 auto', padding: '56px 64px', fontFamily: 'Geist, sans-serif', boxSizing: 'border-box' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 32, paddingBottom: 22, borderBottom: `1px solid ${DOC.border}` }}>
            <div>
              <img src="/images/Pale_logo_EX.png" alt="Example Content" style={{ height: 30, objectFit: 'contain', filter: 'invert(1)', opacity: 0.85, marginBottom: 12 }} />
              <div style={{ fontSize: 10, letterSpacing: '0.18em', textTransform: 'uppercase', color: DOC.muted }}>{doc.label} — Internal</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: DOC.heading }}>{data.projectTitle || 'Untitled project'}{data.client ? ` · ${data.client}` : ''}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 10, letterSpacing: '0.18em', textTransform: 'uppercase', color: DOC.muted, marginBottom: 4 }}>Date</div>
              <div style={{ fontSize: 12, color: DOC.heading }}>{new Date().toLocaleDateString('en-NZ', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
            </div>
          </div>
          <div className="doc-print-content" dangerouslySetInnerHTML={{ __html: doc.html }} />
          <div style={{ marginTop: 48, paddingTop: 20, borderTop: `1px solid ${DOC.border}`, textAlign: 'center', fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: DOC.faint }}>
            Example Content Ltd · examplecontent.co.nz
          </div>
        </div>
      ))}
    </>
  )
}
