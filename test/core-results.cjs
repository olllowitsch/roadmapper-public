// M150.100 test helper: synthetic REVIEW reporters answer every case of a
// derived core check plan. Accepts a definition (snapshot or offer) or the
// REVIEW format text, which embeds the assignment as one JSON line.
function assignment(source) {
  if (source && typeof source === 'object') return source.package_review ?? assignment(source.review_format);
  // jsonb read-back reorders keys, so look for the parseable line with package_ids.
  for (const line of String(source ?? '').split('\n').filter(item => item.startsWith('{'))) {
    try { const value = JSON.parse(line); if (Array.isArray(value?.package_ids)) return value; } catch { /* example template */ }
  }
}
exports.coreResults = (source, evidence = 'Synthetic core check ') => {
  const plan = assignment(source);
  if (plan?.core_plan?.source !== 'released_definition') return {};
  return { core_tests: plan.core_plan.core_tests.map(test => ({ id: test.id, status: 'pass', evidence: evidence + test.id })),
    ...(plan.carried_tests?.length && { additional_tests: plan.carried_tests.map(({ source_review, ...test }) =>
      ({ ...test, status: 'pass', evidence: evidence + test.id })) }) };
};
