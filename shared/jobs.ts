import type { InferOutput } from "valibot"
import type { JobReport } from "../server/utils/everyplace-schemas.ts"
import { windowDays } from "./usage-view.ts"

export type MachineJobs = InferOutput<typeof JobReport> & { machineId: string }

interface JobBucket {
  day: string
  count: number
  waitMs: number
  runMs: number
  waitedLonger: number
  remote: number
  retried: number
  failed: number
  neverStarted: number
  wait: number | null
  run: number | null
}

export function jobUsage(reports: Pick<MachineJobs, "days">[], lane: string, now: number) {
  const dates = windowDays(7, now)
  const buckets = new Map<string, JobBucket>()
  const days: JobBucket[] = []
  for (let i = 0; i < dates.length; i++) {
    const day = dates[i]!
    const bucket: JobBucket = {
      day, count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 0, wait: null, run: null,
    }
    days.push(bucket)
    buckets.set(day, bucket)
  }
  let count = 0
  let waitMs = 0
  let runMs = 0
  let waitedLonger = 0
  let remote = 0
  let retried = 0
  let failed = 0
  let neverStarted = 0
  for (let i = 0; i < reports.length; i++) {
    const reportDays = reports[i]!.days
    for (let j = 0; j < reportDays.length; j++) {
      const row = reportDays[j]!
      if (lane && row.lane !== lane) continue
      const bucket = buckets.get(row.day)
      if (!bucket) continue
      bucket.count += row.count
      bucket.waitMs += row.waitMs
      bucket.runMs += row.runMs
      bucket.waitedLonger += row.waitedLonger
      bucket.remote += row.remote
      bucket.retried += row.retried
      bucket.failed += row.failed
      bucket.neverStarted += row.neverStarted
      count += row.count
      waitMs += row.waitMs
      runMs += row.runMs
      waitedLonger += row.waitedLonger
      remote += row.remote
      retried += row.retried
      failed += row.failed
      neverStarted += row.neverStarted
    }
  }
  let peak = 1
  for (let i = 0; i < days.length; i++) {
    const bucket = days[i]!
    if (bucket.count) {
      const wait = bucket.waitMs / bucket.count
      const run = bucket.runMs / bucket.count
      bucket.wait = wait
      bucket.run = run
      const total = wait + run
      if (total > peak) peak = total
    }
  }
  return {
    count,
    waitMs,
    runMs,
    waitedLonger,
    remote,
    retried,
    failed,
    neverStarted,
    wait: count ? waitMs / count : null,
    run: count ? runMs / count : null,
    days,
    peak,
  }
}
