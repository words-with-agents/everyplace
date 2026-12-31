export const skippedText = ({ count, reasons }) => `Not counted: ${count} transcripts or folders that could not be opened (${reasons.join(", ")}).`

// What `everyplace usage` prints for a person: a sample list or the daily totals.
export function usageText(report) {
  const skipped = report.skipped ? [skippedText(report.skipped)] : []
  if (report.samples) {
    const lines = ["Skill samples · UTC · first of every three calls per skill"]
    if (!report.samples.length) lines.push("No skill calls on this page.")
    for (const row of report.samples) lines.push(`${row.at}  ${row.source}  ${row.previous ?? "–"} → ${row.name} (${row.assessment}) → ${row.next ?? "–"}`)
    for (const skill of report.currentSkills ?? []) lines.push(`Current ${skill.name} · ${skill.clauses} clauses · ${skill.conflicts} conflicts · ${skill.review} to review`)
    if (report.nextPage) lines.push(`Continue with --page ${report.nextPage}`)
    lines.push(...skipped)
    return lines.join("\n")
  }
  const lines = ["Local activity · UTC · all projects"]
  if (!report.days.length) lines.push("No Claude Code, Codex or proxy activity found.")
  for (const row of [...report.days].reverse()) {
    const name = row.server ? row.server + "/" + row.name : row.name
    const time = row.timed ? `${row.durationMs} ms across ${row.timed} timed` : "time unknown"
    lines.push(`${row.day}  ${row.kind}  ${name}  ×${row.calls}  ${row.errors} failed  ${time}`)
  }
  lines.push(...skipped)
  return lines.join("\n")
}
