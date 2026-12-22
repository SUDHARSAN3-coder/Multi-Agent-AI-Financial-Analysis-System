/* Adds detailed deterministic evaluation output to the existing AI Agents view. */
(function () {
  const renderPrevious = window.renderDocumentAgent;
  if (typeof renderPrevious !== 'function') return;

  window.renderDocumentAgent = function renderDocumentAgentWithQualityScores() {
    const html = renderPrevious();
    const evaluation = currentExecution && currentExecution.evaluation;
    if (!evaluation || !evaluation.category_scores) return html;

    const start = html.indexOf('<h3>Evaluation scores and verdict</h3>');
    const summaryMarkers = [
      '<details open><summary>Deterministic evidence summary</summary>',
      '<details open><summary>AI analysis output</summary>',
    ];
    let detailsStart = -1;
    for (const marker of summaryMarkers) {
      const idx = html.indexOf(marker, start);
      if (idx >= 0) {
        detailsStart = idx;
        break;
      }
    }
    const afterStartCandidates = [
      html.indexOf('<h3>Issues</h3>', start),
      html.indexOf('<h3>Recommendations</h3>', start),
      detailsStart,
      html.lastIndexOf('</div>'),
    ].filter(idx => idx >= 0);
    const end = afterStartCandidates.length ? Math.min(...afterStartCandidates) : -1;
    if (start < 0 || end < 0) return html;

    const scoreRows = [['Overall technical score', evaluation.overall_score],
      ...Object.entries(evaluation.category_scores)];
    const counts = evaluation.counts || {};
    const countRows = [
      ['Expected metric categories', counts.expected_metric_categories],
      ['Accepted metrics', counts.accepted_metrics],
      ['Rejected metrics', counts.rejected_metrics],
      ['Review required', counts.review_required_metrics],
      ['Failed extraction batches', counts.failed_extraction_batches],
      ['Risk findings supported', `${counts.supported_risk_findings ?? 0}/${counts.risk_findings ?? 0}`],
    ];
    const scoreCards = scoreRows.map(([label, score]) =>
      `<div class="metric"><div class="label">${esc(label.replaceAll('_', ' '))}</div><div class="value">${esc(score)}<small>/100</small></div></div>`
    ).join('');
    const countCards = countRows.map(([label, value]) =>
      `<div class="activity"><span>${esc(label)}</span><strong>${esc(value ?? 0)}</strong></div>`
    ).join('');
    const section = `<h3>Deterministic evaluation</h3><p><strong>${esc(evaluation.verdict || 'Unavailable')}</strong> · Technical evidence-quality score: ${esc(evaluation.overall_score)}/100</p><p class="muted">${esc(evaluation.formula || '')}</p><div class="grid">${scoreCards}</div><h4>Evaluation counts</h4><div class="grid">${countCards}</div><h4>Failed checks</h4>${listHTML(evaluation.failed_checks)}<h4>Warnings</h4>${listHTML(evaluation.warnings)}<h4>Reasons for deductions</h4>${listHTML((evaluation.deductions || []).map(item => `${item.category}: -${item.points} points. ${item.reason}`))}<p class="muted">${esc(evaluation.disclaimer || 'Technical evaluation only; not investment advice or an audit opinion.')}</p>`;
    const tailBoundary = detailsStart >= end ? detailsStart : html.lastIndexOf('</div>');
    const recommendations = html.slice(end, tailBoundary);
    const tail = html.slice(tailBoundary);
    return html.slice(0, start) + section + recommendations + tail;
  };
})();
