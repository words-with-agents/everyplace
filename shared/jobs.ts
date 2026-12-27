import type { InferOutput } from "valibot"
import type { JobReport } from "../server/utils/everyplace-schemas.ts"
import { windowDays } from "./usage-view.ts"

export type MachineJobs = InferOutput<typeof JobReport> & { machineId: string }
type Day = MachineJobs["days"][number]

function totals(rows: Day[]) {
  const result = { count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 0 }
  for (const row of rows) {
    for (const key of Object.keys(result) as (keyof typeof result)[]) result[key] += row[key]
  }
  return {
    ...result,
    wait: result.count ? result.waitMs / result.count : null,
    run: result.count ? result.runMs / result.count : null,
  }
}

export function jobUsage(reports: Pick<MachineJobs, "days">[], lane: string, now: number) {
  const dates = windowDays(7, now)
  const rows = reports.flatMap(report => report.days).filter(row => (!lane || row.lane === lane) && dates.includes(row.day))
  const days = dates.map(day => ({ day, ...totals(rows.filter(row => row.day === day)) }))
  return { ...totals(rows), days, peak: Math.max(1, ...days.map(day => (day.wait ?? 0) + (day.run ?? 0))) }
}
