// Schema 058 introduced Fixes. Older schemas contain only regular checkpoints.
export const fixesVersionSql = "to_jsonb(c)->>'fixes_product_version_id'";

// Regular checkpoints carry forward. A Fixes collection belongs only to its own version.
export function checkpointVersionSql(cutoff: '$2' | '$3' | '$4') {
  return `(CASE WHEN ${fixesVersionSql} IS NULL
    THEN ${cutoff}::integer IS NULL OR pv.sequence_number <= ${cutoff}
    ELSE ${fixesVersionSql} = pv.id::text AND (${cutoff} IS NULL OR pv.sequence_number = ${cutoff}) END)`;
}
