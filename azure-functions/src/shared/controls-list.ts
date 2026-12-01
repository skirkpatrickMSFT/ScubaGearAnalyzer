/**
 * The per-control rows returned to Power Apps by parse-results and storage-fetchBlob, including the
 * deterministic why / how-to-fix guidance.
 */

import type { ExclusionContext, ParsedControl } from './types.js';
import { getControlExclusionNote, PRODUCT_DISPLAY_NAMES } from './scubagear-parser.js';
import type { ScanMap } from './analysis.js';
import { buildFixGuidance } from './fix-guidance.js';

export function buildControlsList(controls: ParsedControl[], exclusionContext: ExclusionContext | null) {
  const scans: ScanMap = {};
  for (const c of controls) {
    scans[c.controlId] = { status: c.status, reportDetails: c.reportDetails, actualValue: c.actualValue };
  }

  return controls.map((c) => {
    const excNote = getControlExclusionNote(c.controlId, exclusionContext);
    const fix = buildFixGuidance(c, exclusionContext, scans);
    return {
      controlId: c.controlId,
      product: c.product,
      productDisplayName: PRODUCT_DISPLAY_NAMES[c.product] || c.product,
      section: c.section,
      status: c.status,
      criticality: c.criticality,
      reportDetails: c.reportDetails.slice(0, 500),
      requirementMet: c.requirementMet,
      isOmitted: c.isOmitted || false,
      isIncorrectResult: c.isIncorrectResult || false,
      actualValue: c.actualValue ? c.actualValue.slice(0, 8000) : '',
      hasExclusions: excNote.length > 0,
      exclusionNote: excNote,
      baselineStatus: c.baselineStatus || 'current',
      baselineNote: c.baselineNote || '',
      replacedBy: c.replacedBy ? c.replacedBy.join(', ') : '',
      fixType: fix.fixType,
      fixSummary: fix.fixSummary,
      whyFailing: fix.whyFailing,
      howToFix: fix.howToFix,
      quickWin: fix.quickWin,
    };
  });
}
