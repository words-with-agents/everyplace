import type { MachineJobs } from "../../shared/jobs"
import { jobsOf, mergeJobs, type JobsAnswer } from "../utils/link-sessions"

function sameLiveJob(a: MachineJobs["queue"][number], b: MachineJobs["queue"][number]) {
  return a.project === b.project
    && a.lane === b.lane
    && a.submittedAt === b.submittedAt
    && a.startedAt === b.startedAt
    && a.remote === b.remote
    && a.estimateMs === b.estimateMs
}

function sameFinishedJob(a: MachineJobs["recent"][number], b: MachineJobs["recent"][number]) {
  return a.project === b.project
    && a.lane === b.lane
    && a.submittedAt === b.submittedAt
    && a.startedAt === b.startedAt
    && a.remote === b.remote
    && a.endedAt === b.endedAt
    && a.runMs === b.runMs
    && a.failed === b.failed
    && a.retried === b.retried
}

function sameJobDay(a: MachineJobs["days"][number], b: MachineJobs["days"][number]) {
  return a.day === b.day
    && a.lane === b.lane
    && a.count === b.count
    && a.waitMs === b.waitMs
    && a.runMs === b.runMs
    && a.waitedLonger === b.waitedLonger
    && a.failed === b.failed
    && a.retried === b.retried
    && a.remote === b.remote
    && a.neverStarted === b.neverStarted
}

function sameJobProject(a: MachineJobs["projects"][number], b: MachineJobs["projects"][number]) {
  return a.project === b.project
    && a.count === b.count
    && a.waitMs === b.waitMs
    && a.runMs === b.runMs
}

type JobHistory = Pick<MachineJobs, "machineId" | "recent" | "days" | "projects">

function sameHistory(a: JobHistory, b: JobHistory) {
  return a.machineId === b.machineId
    && a.recent.length === b.recent.length
    && a.days.length === b.days.length
    && a.projects.length === b.projects.length
    && a.recent.every((job, i) => sameFinishedJob(job, b.recent[i]!))
    && a.days.every((day, i) => sameJobDay(day, b.days[i]!))
    && a.projects.every((project, i) => sameJobProject(project, b.projects[i]!))
}

function sameJobReport(a: MachineJobs, b: MachineJobs) {
  return a.reportedAt === b.reportedAt
    && a.liveCount === b.liveCount
    && a.queue.length === b.queue.length
    && a.queue.every((job, i) => sameLiveJob(job, b.queue[i]!))
    && sameHistory(a, b)
}

/** The fleetjobs reports of this workspace's computers, read live over the link pairings of this browser every 15 s. */
export function useComputerJobs(machineIds: () => string[], options: { poll?: boolean } = {}) {
  const read = useLinkRead<JobsAnswer>("jobs.report", machineIds, { every: 15_000, poll: options.poll })
  const reports = computed<MachineJobs[]>((previous) => {
    const ids = new Set(machineIds())
    const next = mergeJobs(read.live.value.map(({ answer }) => jobsOf(answer, ids)))
    if (previous && previous.length === next.length && next.every((report, i) => sameJobReport(report, previous[i]!))) {
      return previous
    }
    return next
  })
  // Live polls always advance reportedAt. Only the queue needs that freshness signal.
  const history = computed<JobHistory[]>((previous) => {
    const next = reports.value
    if (previous && previous.length === next.length && next.every((report, i) => sameHistory(report, previous[i]!))) {
      return previous
    }
    return next.map(({ machineId, recent, days, projects }) => ({ machineId, recent, days, projects }))
  })
  return { reports, history, links: read.links, loaded: read.loaded, status: read.status, refresh: read.refresh }
}
