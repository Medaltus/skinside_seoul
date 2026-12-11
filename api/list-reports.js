/**
 * api/list-reports.js  (combined skinside SEOUL + PB & Jay repo)
 *
 * Powers the "Prior Monthly Reports" card on each brand's external Sales >
 * Overview tab — same idea as the VB Cosmetics dashboard's card, reading the
 * same shared "Reports Archive" Drive folder (1z4ivJTBMVs6mttDO4E4c76OjknkFOg2P),
 * where Jaclyn keeps every brand's monthly PDF.
 *
 *   GET /api/list-reports?brand=skinside-seoul   → that brand's PDFs only
 *   GET /api/list-reports?brand=pbj
 *       → { files: [{ id, name, year, month, modifiedTime, href }] }, newest first
 *   GET /api/list-reports?brand=pbj&download=<fileId>
 *       → streams that PDF (only if it sits in the Reports Archive folder AND
 *         its name belongs to that brand — never another brand's file).
 *
 * Why downloads go through this endpoint: the folder is on a Shared Drive the
 * brand's own people can't open, so a plain Drive link would ask them to sign
 * in / request access. Streaming through the service account means the link
 * just works for anyone viewing the dashboard.
 *
 * One file for both list + download on purpose — keeps the repo at a single
 * extra serverless function.
 *
 * Brand ↔ file matching is by file NAME (the folder holds every brand's
 * reports). Names are compared lowercased with everything but letters/digits
 * removed, so all the real spellings in the folder match:
 *   skinside-seoul: "Skinside_Seoul_Partnership_Report_October_2026.pdf",
 *                   "skinside_SEOUL_Partnership_Report_July2026.pdf"
 *   pbj:            "PB_and_Jay_Partnership_Report_October_2026.pdf",
 *                   "PB_&_Jay_Partnership_Report_08_August_2026.pdf",
 *                   "PB_&_Jay_Partnership_Report_July2026.pdf"
 * Report month/year are read from the month name + 4-digit year in the name.
 *
 * Auth: same service account as upload-insight-image.js (already has access
 * to this folder) — GOOGLE_CLIENT_EMAIL + GOOGLE_PRIVATE_KEY. No new env vars.
 */

const { google } = require('googleapis');

const REPORTS_FOLDER_ID = '1z4ivJTBMVs6mttDO4E4c76OjknkFOg2P';

// File-name prefixes (after normalizing) that belong to each brand.
const BRAND_PREFIXES = {
  'skinside-seoul': ['skinsideseoul'],
  'pbj': ['pbandjay', 'pbjay', 'pbj'],
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

function belongsToBrand(name, brand) {
  const n = norm(name);
  return (BRAND_PREFIXES[brand] || []).some(p => n.startsWith(p));
}

// "…_October_2026.pdf", "…_08_August_2026.pdf", "…_July2026.pdf" → { year, month }
function parseReportMonth(name) {
  const s = String(name || '').replace(/[_\-.]+/g, ' ').toLowerCase();
  const m = s.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s*(\d{4})/);
  if (!m) return null;
  return { year: parseInt(m[2], 10), month: MONTHS.indexOf(m[1]) + 1 };
}

function driveClient() {
  const auth = new google.auth.JWT(
    process.env.GOOGLE_CLIENT_EMAIL,
    null,
    (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    ['https://www.googleapis.com/auth/drive.readonly']
  );
  return google.drive({ version: 'v3', auth });
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const brand = String((req.query && req.query.brand) || '').trim().toLowerCase();
  if (!BRAND_PREFIXES[brand]) {
    return res.status(400).json({ error: `brand must be one of: ${Object.keys(BRAND_PREFIXES).join(', ')}` });
  }
  if (!process.env.GOOGLE_CLIENT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
    console.error('[api/list-reports] Missing GOOGLE_CLIENT_EMAIL / GOOGLE_PRIVATE_KEY env vars');
    return res.status(500).json({ error: 'Server is not configured for Drive access' });
  }

  const drive = driveClient();
  const downloadId = String((req.query && req.query.download) || '').trim();

  try {
    // ── Download one report ────────────────────────────────────────────
    if (downloadId) {
      if (!/^[A-Za-z0-9_-]{10,}$/.test(downloadId)) return res.status(400).json({ error: 'Invalid file id' });
      const meta = await drive.files.get({
        fileId: downloadId,
        fields: 'id, name, mimeType, parents, trashed',
        supportsAllDrives: true,
      });
      const f = meta.data || {};
      const inFolder = (f.parents || []).includes(REPORTS_FOLDER_ID);
      if (!inFolder || f.trashed || f.mimeType !== 'application/pdf' || !belongsToBrand(f.name, brand)) {
        return res.status(404).json({ error: 'Report not found' });
      }
      const file = await drive.files.get(
        { fileId: downloadId, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      const buf = Buffer.from(file.data);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Content-Disposition', `inline; filename="${String(f.name).replace(/"/g, '')}"`);
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(buf);
    }

    // ── List this brand's reports ──────────────────────────────────────
    const all = [];
    let pageToken;
    do {
      const r = await drive.files.list({
        q: `'${REPORTS_FOLDER_ID}' in parents and mimeType = 'application/pdf' and trashed = false`,
        fields: 'nextPageToken, files(id, name, modifiedTime)',
        pageSize: 200,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        corpora: 'allDrives',
      });
      all.push(...(r.data.files || []));
      pageToken = r.data.nextPageToken;
    } while (pageToken);

    const files = all
      .filter(f => belongsToBrand(f.name, brand))
      .map(f => {
        const ym = parseReportMonth(f.name);
        return ym ? {
          id: f.id, name: f.name, year: ym.year, month: ym.month, modifiedTime: f.modifiedTime,
          href: `/api/list-reports?brand=${encodeURIComponent(brand)}&download=${encodeURIComponent(f.id)}`,
        } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (b.year - a.year) || (b.month - a.month));

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=60');
    return res.status(200).json({ files });
  } catch (err) {
    console.error('[api/list-reports]', err.message);
    return res.status(500).json({ error: err.message || 'Could not list reports' });
  }
};
