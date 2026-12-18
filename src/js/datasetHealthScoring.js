export const DEFAULT_SIM_THRESHOLD = 0.88;
export const DEFAULT_OUTLIER_Z = 2.3;

export function scoreTone(score) {
  if (score >= 85) return 'good';
  if (score >= 65) return 'warn';
  return 'bad';
}

export function aspectBucketForDims(width, height) {
  if (!width || !height || width <= 0 || height <= 0) return null;
  const ratio = width / height;
  if (ratio >= 1.15) return 'landscape';
  if (ratio <= 1 / 1.15) return 'portrait';
  return 'square';
}

/**
 * Recompute the 0–100 dataset health score, grade, filtered redundant pairs,
 * filtered outliers, and summary verdict live when thresholds change.
 */
export function computeLiveHealthSummary(
  report,
  simThreshold = DEFAULT_SIM_THRESHOLD,
  outlierZ = DEFAULT_OUTLIER_Z,
) {
  if (!report || !report.total || report.total < 2) {
    return {
      score: report?.total === 1 ? 100 : 0,
      grade: report?.total === 1 ? 'A' : '—',
      redundantPairs: [],
      redundantPaths: [],
      outlierItems: [],
      outlierPaths: [],
      verdict: report?.total === 1 ? 'Add more images to run embedding analytics' : 'No images analyzed',
    };
  }

  const n = report.total;
  const allPairs = report.redundancy?.pairs || [];
  const redundantPairs = allPairs.filter((p) => p.similarity >= simThreshold);
  const redundantPathSet = new Set();
  for (const p of redundantPairs) {
    redundantPathSet.add(p.pathB);
  }
  const redundantPaths = [...redundantPathSet];

  const allOutliers = report.outliers?.items || [];
  const outlierItems = allOutliers.filter((o) => o.zScore >= outlierZ && o.distance >= 0.34);
  const outlierPaths = outlierItems.map((o) => o.path);

  const hotspots = report.hotspots || [];
  const hotspotMaxShare = hotspots.reduce((m, h) => Math.max(m, h.share || 0), 0);

  const ent = report.aspect?.entanglement || {};

  let penalty = 0;
  // Redundancy penalty (up to 32 pts)
  penalty += Math.min(32, (redundantPaths.length / n) * 145);
  // Outlier penalty (up to 24 pts)
  penalty += Math.min(24, (outlierPaths.length / n) * 130);
  // Dominant subject hotspot penalty (up to 20 pts)
  if (hotspotMaxShare >= 0.15) {
    penalty += Math.min(20, (hotspotMaxShare - 0.12) * 55);
  }
  // Style-aspect entanglement penalty (up to 24 pts)
  if (ent.detected) {
    penalty += Math.min(24, 12 + Math.max(0, (ent.zScore || 0) - 3.2) * 1.8);
  }

  const score = Math.round(Math.max(0, Math.min(100, 100 - penalty)));
  const grade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D';

  const issues = [];
  if (ent.detected) issues.push('aspect–style entanglement');
  if (redundantPairs.length > 0) issues.push(`${redundantPairs.length} redundant pair${redundantPairs.length === 1 ? '' : 's'}`);
  if (outlierPaths.length > 0) issues.push(`${outlierPaths.length} outlier${outlierPaths.length === 1 ? '' : 's'}`);
  if (hotspotMaxShare >= 0.15) issues.push('subject hotspot');

  let verdict;
  if (issues.length === 0) {
    verdict = 'Cohesive & well-balanced — ready to train';
  } else {
    const lead = issues.slice(0, 2).join(' + ');
    verdict = lead.charAt(0).toUpperCase() + lead.slice(1) + (issues.length > 2 ? ` (+${issues.length - 2} more)` : '');
  }

  return {
    score,
    grade,
    redundantPairs,
    redundantPaths,
    outlierItems,
    outlierPaths,
    verdict,
  };
}
